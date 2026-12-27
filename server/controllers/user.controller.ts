import bcryptjs from 'bcryptjs';
import type { Request, Response } from 'express';

import type { OwnProfile, ProfileResponse, PublicProfile } from '@shared/api.js';

import User, { type UserDocument } from '../models/user.model.js';
import { API_PREFIX } from '../config/apiPaths.js';
import { destroyAssets, isCloudinaryConfigured, uploadImage } from '../config/cloudinary.js';
import type { ProfileQuery, UpdateProfileBody } from '../schemas/index.js';
import { createLogger } from '../config/logger.js';
import { sellerRatingOf } from './sellerReview.controller.js';
import AddBook from '../models/AddBook.model.js';
import Order from '../models/Order.model.js';
import { revokeOtherSessions } from '../utils/refreshToken.js';
import { readRefreshCookie } from '../utils/authCookies.js';
import { dispatchShopMail, passwordChangedEmail, payoutNumberChangedEmail } from '../utils/shopMail.js';
import { newPasswordProblem } from '../utils/breachedPassword.js';
import { errorMessage, isDuplicateKeyError } from '../utils/error.js';
import { hashPassword } from '../utils/passwordHash.js';
import { securityEvent } from '../utils/securityLog.js';
import { languageOf, t } from '../utils/language.js';

const log = createLogger('user');

const userNotFound = (req: Parameters<typeof t>[0]): string => t(req, 'User not found', 'ব্যবহারকারীকে পাওয়া যায়নি');
const serverError = (req: Parameters<typeof t>[0]): string => t(req, 'Server error', 'সার্ভারে একটি সমস্যা হয়েছে');
const usernameTaken = (req: Parameters<typeof t>[0]): string =>
    t(req, 'Username already exists', 'এই ইউজারনেমটি আগেই নেওয়া হয়েছে');

/** What each required field is called in Bangla, for the message that it cannot be empty. */
const FIELD_BN: Record<string, string> = { username: 'ইউজারনেম', email: 'ই-মেইল', password: 'পাসওয়ার্ড' }; // NOSONAR: a label, not a password

// Fetch user profile
export const getUserProfile = async (
    req: Request<unknown, unknown, unknown, ProfileQuery>,
    res: Response
): Promise<void> => {
    try {
        // A profile may be viewed by its owner, an administrator, or
        // anyone looking at a seller's public details on a listing.
        const requested = req.query.email;
        const email = requested || req.user?.email;
        if (!email) {
            res.status(400).json({ message: t(req, 'Email required', 'ই-মেইল দিন') });
            return;
        }
        const user = await User.findOne({ email: String(email) });
        if (!user) {
            res.status(404).json({ message: userNotFound(req) });
            return;
        }

        // Anyone may see the handle and avatar attached to a listing. The
        // contact details are only for the owner and administrators - without
        // this split, any address, phone number and date of birth in the
        // database could be read by e-mail address alone.
        const isOwnerOrAdmin =
            req.user?.role === 'admin' || req.user?.email === user.email;

        const publicProfile: PublicProfile = {
            username: user.username,
            email: user.email,
            profilePicture: user.profilePicture || null,
            buyerBanner: bannerUrl(user, 'buyer'),
            sellerBanner: bannerUrl(user, 'seller'),
            sellerRating: await sellerRatingOf(user._id),
        };

        const ownProfile: OwnProfile = {
            ...publicProfile,
            address: user.address,
            phone: user.phone,
            bkashMerchant: user.bkashMerchant,
            dateOfBirth: user.dateOfBirth?.toISOString(),
            gender: user.gender,
            role: user.role,
            twoFactor: Boolean(user.twoFactor),
            passwordSet: user.passwordSet !== false,
            pendingEmail: user.pendingEmail ?? null,
        };

        const body: ProfileResponse = isOwnerOrAdmin ? ownProfile : publicProfile;
        res.status(200).json(body);
    } catch (error) {
        log.error({ err: error }, 'Error fetching profile');
        res.status(500).json({ message: serverError(req) });
    }
};

type BannerRole = 'buyer' | 'seller';
const BANNER_FIELDS = { buyer: 'buyerBanner', seller: 'sellerBanner' } as const;

/** A banner's address: hosted as it is, or the endpoint that serves it. */
const bannerUrl = (user: UserDocument, role: BannerRole): string | null => {
    const stored = user[BANNER_FIELDS[role]];
    if (!stored) return null;
    if (/^https?:\/\//.test(stored)) return stored;
    // The version makes a replaced banner a new address, so a browser holding
    // the old one for its day of cache does not keep showing it.
    const version = user.updatedAt ? user.updatedAt.getTime() : 0;
    return `${API_PREFIX}/user/${encodeURIComponent(user.email)}/banner/${role}?v=${version}`;
};

/**
 * Banners are wide photographs, and bigger than an avatar. The page scales
 * them down before sending; this is the ceiling for anything that did not.
 */
const MAX_BANNER_BYTES = 3 * 1024 * 1024;

/** Stores a banner: on Cloudinary when it is configured, inline otherwise. */
const storeBanner = async (file: Express.Multer.File): Promise<{ url: string; publicId: string | null }> => {
    const dataUri = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
    if (!isCloudinaryConfigured()) return { url: dataUri, publicId: null };
    const uploaded = await uploadImage(dataUri, { folder: 'bookstorebd/banners' });
    return { url: uploaded.secure_url, publicId: uploaded.public_id };
};

/** Fields a profile update may clear outright, rather than only replace. */
const CAN_BE_UNSET = ['address', 'phone', 'bkashMerchant', 'dateOfBirth', 'gender', 'profilePicture'] as const;

/** Fields that must never be sent as an empty value. */
const REQUIRED_FIELDS = ['username', 'email', 'password'] as const;

/** Fields a caller may set on their own profile. */
const UPDATABLE_FIELDS = ['username', 'address', 'phone', 'bkashMerchant', 'dateOfBirth', 'gender'] as const;

// Update user profile
export const updateUserProfile = async (
    req: Request<unknown, unknown, UpdateProfileBody>,
    res: Response
): Promise<void> => {
    try {
        // Always the caller's own profile - a body-supplied e-mail would
        // let anyone rewrite another account.
        const email = req.user?.email;
        const body = req.body as Record<string, unknown>;
        const updateFields: Record<string, unknown> = {};
        const unsetFields: Record<string, string> = {};

        // Check for required fields (must not be empty string or undefined/null)
        for (const field of REQUIRED_FIELDS) {
            if (Object.prototype.hasOwnProperty.call(body, field)) {
                if (body[field] === '' || body[field] === undefined || body[field] === null) {
                    res.status(400).json({
                        message: t(
                            req,
                            `${field.charAt(0).toUpperCase() + field.slice(1)} cannot be empty`,
                            `${FIELD_BN[field] ?? field} ফাঁকা রাখা যাবে না`
                        ),
                    });
                    return;
                }
            }
        }

        // Handle updatable fields
        for (const field of UPDATABLE_FIELDS) {
            if (!Object.prototype.hasOwnProperty.call(body, field)) continue;

            const value = body[field];
            if (value === '' && (CAN_BE_UNSET as readonly string[]).includes(field)) {
                unsetFields[field] = '';
            } else if (value !== '' && value !== undefined && value !== null) {
                updateFields[field] = value;
            }
        }

        // Handle password: only update if provided and non-empty. Always hash;
        // storing the raw value here would leave plaintext passwords in the
        // database for every profile update.
        const newPassword = typeof req.body.password === 'string' ? req.body.password : '';
        const changingPassword = newPassword !== '';
        if (changingPassword) {
            const weak = await newPasswordProblem(newPassword, {
                email,
                username: typeof body.username === 'string' ? body.username : req.user?.username,
            }, languageOf(req));
            if (weak) {
                res.status(400).json({ message: weak });
                return;
            }
            updateFields.password = hashPassword(newPassword);
        }

        // Pictures arrive as named files: the one profile picture, and a
        // banner for each role.
        const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;

        // Handle profile picture as base64
        const picture = files.profilePicture?.[0];
        if (picture) {
            updateFields.profilePicture = `data:${picture.mimetype};base64,${picture.buffer.toString('base64')}`;
        } else if (Object.prototype.hasOwnProperty.call(body, 'profilePicture') && req.body.profilePicture === '') {
            unsetFields.profilePicture = '';
        }

        const bannerChanges: BannerRole[] = [];
        for (const role of ['buyer', 'seller'] as const) {
            const field = BANNER_FIELDS[role];
            const upload = files[field]?.[0];
            if (upload && upload.size > MAX_BANNER_BYTES) {
                res.status(413).json({ message: t(req, 'A banner can be at most 3 MB', 'ব্যানার সর্বোচ্চ ৩ MB হতে পারে') });
                return;
            }
            if (upload || body[field] === '') bannerChanges.push(role);
        }

        // Check for unique username/email if changed
        const currentUser = await User.findOne({ email });
        if (!currentUser) {
            res.status(404).json({ message: userNotFound(req) });
            return;
        }
        /*
         * The password, or where the money goes, only with the current
         * password: an open session on a borrowed phone should not be enough
         * to take over the account or redirect a seller's payouts. An account
         * made through Google has no password to give until it sets one.
         */
        const changingPayout =
            typeof updateFields.bkashMerchant === 'string' &&
            Boolean(currentUser.bkashMerchant) &&
            updateFields.bkashMerchant !== currentUser.bkashMerchant;
        const removingPayout = 'bkashMerchant' in unsetFields && Boolean(currentUser.bkashMerchant);
        if ((changingPassword || changingPayout || removingPayout) && currentUser.passwordSet !== false) {
            const given = typeof body.currentPassword === 'string' ? body.currentPassword : '';
            if (!given || !bcryptjs.compareSync(given, currentUser.password)) {
                securityEvent(req, 'account.reauth.failure', {
                    reason: given ? 'bad_password' : 'missing_password',
                    extra: { change: changingPassword ? 'password' : 'bkash' },
                });
                // 403, not 401: the session is fine, and a 401 would sign them out.
                res.status(403).json({
                    code: 'current-password',
                    message: given
                        ? t(req, 'Your current password is not correct', 'বর্তমান পাসওয়ার্ডটি সঠিক নয়')
                        : t(req, 'Enter your current password to change this', 'এটি বদলাতে বর্তমান পাসওয়ার্ড দিন'),
                });
                return;
            }
        }
        if (changingPassword) updateFields.passwordSet = true;

        /*
         * The payout number stays while it is needed: books on sale are sold
         * to be paid for, and sales not yet paid out are paid to it.
         */
        if (removingPayout) {
            if (await AddBook.exists({ sellerEmail: currentUser.email, stock: { $gt: 0 } })) {
                res.status(409).json({
                    code: 'payout-number-in-use',
                    message: t(
                        req,
                        'Your books on sale need a bKash number so you can be paid. Set their stock to 0 first, or change the number instead.',
                        'বিক্রির জন্য রাখা বইয়ের টাকা পেতে একটি বিকাশ নম্বর লাগবে। আগে সেগুলোর স্টক ০ করুন, অথবা নম্বরটি বদলে দিন।'
                    ),
                });
                return;
            }
            if (await Order.exists({ sellerEmail: currentUser.email, status: { $ne: 'Cancelled' }, sellerPaidAt: null, isReturned: { $ne: 1 } })) {
                res.status(409).json({
                    code: 'payout-number-in-use',
                    message: t(
                        req,
                        'Some of your sales are still to be paid to this number. You can remove it once they have been paid, or change it instead.',
                        'আপনার কিছু বিক্রির টাকা এখনো এই নম্বরে পাঠানো বাকি। টাকা পাঠানো হয়ে গেলে নম্বরটি সরাতে পারবেন, অথবা এখনই বদলে দিন।'
                    ),
                });
                return;
            }
        }

        if (updateFields.username && updateFields.username !== currentUser.username) {
            const usernameExists = await User.findOne({ username: updateFields.username });
            if (usernameExists) {
                res.status(409).json({ message: usernameTaken(req) });
                return;
            }
        }

        // Only now, once the update is known to be going ahead: an upload
        // for a request that is then refused would be an orphan on Cloudinary.
        const replacedAssets: (string | undefined)[] = [];
        for (const role of bannerChanges) {
            const field = BANNER_FIELDS[role];
            const upload = files[field]?.[0];
            replacedAssets.push(currentUser[`${field}PublicId`] ?? undefined);
            if (upload) {
                const stored = await storeBanner(upload);
                updateFields[field] = stored.url;
                if (stored.publicId) updateFields[`${field}PublicId`] = stored.publicId;
                else unsetFields[`${field}PublicId`] = '';
            } else {
                unsetFields[field] = '';
                unsetFields[`${field}PublicId`] = '';
            }
        }

        const updateQuery: Record<string, unknown> = {};
        if (Object.keys(updateFields).length > 0) updateQuery.$set = updateFields;
        if (Object.keys(unsetFields).length > 0) updateQuery.$unset = unsetFields;

        // Without the password hash, which must never reach the browser or
        // anything logging responses there.
        const user = await User.findOneAndUpdate(
            { email },
            updateQuery,
            { returnDocument: 'after', projection: { password: 0 } }
        );
        if (!user) {
            res.status(404).json({ message: userNotFound(req) });
            return;
        }
        // The pictures they replace, once the new ones are saved.
        await destroyAssets(replacedAssets);
        if (changingPassword) {
            // Everywhere else signed out, and the owner told: if it was not
            // them, they know at once, and whoever did it is out.
            const ended = await revokeOtherSessions(currentUser._id, readRefreshCookie(req));
            securityEvent(req, 'account.password.changed', { extra: { sessions_ended: ended } });
            dispatchShopMail(currentUser.email, passwordChangedEmail());
        }
        if (changingPayout || removingPayout) dispatchShopMail(currentUser.email, payoutNumberChangedEmail(removingPayout));
        // Where a seller's money goes. Never the number itself.
        const settingPayout = typeof updateFields.bkashMerchant === 'string' && !currentUser.bkashMerchant;
        if (changingPayout || removingPayout || settingPayout) {
            securityEvent(req, 'account.bkash.changed', {
                extra: { change: removingPayout ? 'removed' : settingPayout ? 'set' : 'changed' },
            });
        }
        res.status(200).json({ message: t(req, 'Profile updated successfully', 'প্রোফাইল আপডেট হয়েছে'), user });
    } catch (error) {
        // Handle duplicate key error (in case of race condition)
        if (isDuplicateKeyError(error)) {
            if (error.keyPattern?.username) {
                res.status(409).json({ message: usernameTaken(req) });
                return;
            }
            if (error.keyPattern?.email) {
                res.status(409).json({ message: t(req, 'Email already exists', 'এই ই-মেইল দিয়ে আগেই অ্যাকাউন্ট আছে') });
                return;
            }
        }
        res.status(500).json({ message: serverError(req), error: errorMessage(error) });
    }
};
