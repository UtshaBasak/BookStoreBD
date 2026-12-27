import crypto from 'crypto';

import bcryptjs from 'bcryptjs';

import { hashPassword, upgradeHashIfNeeded } from '../utils/passwordHash.js';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import type { AppSessionResponse, SessionResponse, TwoFactorChallenge } from '@shared/api.js';

import User, { type UserDocument } from '../models/user.model.js';
import { errorHandler, isDuplicateKeyError } from '../utils/error.js';
import { config } from '../config/env.js';
import { signAccessToken } from '../utils/jwt.js';
import {
  issueRefreshToken,
  rotateRefreshToken,
  revokeFamily,
  revokeAllForUser,
  revokeOtherSessions,
  hashToken,
  type RotationFailureReason,
} from '../utils/refreshToken.js';
import {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
} from '../utils/authCookies.js';
import RefreshToken from '../models/RefreshToken.model.js';
import type {
  AppRefreshBody,
  ResetPasswordBody,
  SendOtpBody,
  SigninBody,
  SignupBody,
  VerifyOtpBody,
} from '../schemas/index.js';
import { verifyDeviceSignature } from '../utils/deviceKey.js';
import { createLogger } from '../config/logger.js';
import { welcomeNewMember } from '../utils/welcome.js';
import { creditInvites } from '../utils/invites.js';
import { clearFailures, minutesLocked, recordFailure } from '../utils/loginLock.js';
import { noteDevice, type DeviceRequest } from '../utils/deviceAlert.js';
import { securityEvent, type SecurityRequest } from '../utils/securityLog.js';
import { bnDigits, inLanguage, languageOf, requestedLanguage, t, textIn, type Bilingual, type Language } from '../utils/language.js';
import { actingUser } from '../middleware/auth.js';
import { newPasswordProblem } from '../utils/breachedPassword.js';
import { passwordProblems } from '../utils/passwordPolicy.js';
import { alreadyRegisteredEmail, codeEmail, type Email } from '../utils/emailTemplates.js';
import { mailConfigured, sendMail } from '../utils/mailer.js';
import {
  clearCode,
  consumeOtpAttempt,
  hasVerifiedCode,
  issueCode,
  markVerified,
} from '../utils/otpStore.js';

const log = createLogger('auth');

// One-time codes live in MongoDB with a TTL index rather than in a Map in this
// process; utils/otpStore.ts explains why.

/**
 * One answer for every sign-in failure, and one answer for every request for a
 * code, whether or not the address belongs to an account.
 *
 * Two different messages are an oracle. Anyone could feed in a list of
 * addresses and learn which ones have accounts here - a privacy leak on its
 * own, since it says who shops here, and the first step of a credential
 * stuffing run, which begins by narrowing millions of leaked addresses down to
 * the ones a site recognises.
 */
const INVALID_CREDENTIALS: Bilingual = {
  en: 'Invalid email or password',
  bn: 'ই-মেইল বা পাসওয়ার্ড ভুল',
};
const RESET_CODE_SENT: Bilingual = {
  en: 'If that address has an account, a reset code is on its way.',
  bn: 'এই ঠিকানায় অ্যাকাউন্ট থাকলে একটি রিসেট কোড আসছে।',
};
const REGISTER_CODE_SENT: Bilingual = {
  en: 'If that address can be registered, a code is on its way.',
  bn: 'এই ঠিকানা দিয়ে নিবন্ধন করা গেলে একটি কোড আসছে।',
};
const INVALID_CODE: Bilingual = { en: 'Invalid or expired code', bn: 'কোডটি ভুল বা মেয়াদোত্তীর্ণ' };
const SESSION_EXPIRED: Bilingual = {
  en: 'Session expired, please sign in again',
  bn: 'আপনার সেশন শেষ হয়েছে, আবার সাইন ইন করুন',
};
const SERVER_ERROR: Bilingual = { en: 'Internal server error', bn: 'সার্ভারে একটি সমস্যা হয়েছে' };
const USERNAME_EXISTS: Bilingual = { en: 'Username already exists', bn: 'এই ইউজারনেমটি আগেই নেওয়া হয়েছে' };
const EMAIL_EXISTS: Bilingual = { en: 'Email already exists', bn: 'এই ই-মেইল দিয়ে আগেই অ্যাকাউন্ট আছে' };
const ACCOUNT_NOT_FOUND: Bilingual = { en: 'Account not found', bn: 'অ্যাকাউন্টটি পাওয়া যায়নি' };

/** Text in both languages, in the one the request asks for. */
const say = (req: Parameters<typeof languageOf>[0], text: Bilingual): string => textIn(languageOf(req), text);

/** What signing out everywhere else did. */
const loggedOutOthers = (req: Request, ended: number): string =>
  ended
    ? t(req, 'Signed out everywhere else.', 'অন্য সব জায়গা থেকে সাইন আউট করা হয়েছে।')
    : t(req, 'You were not signed in anywhere else.', 'আপনি অন্য কোথাও সাইন ইন করা ছিলেন না।');


/**
 * The body carries the short-lived access token and the details needed to
 * render; the refresh token goes back only in an httpOnly cookie, so page
 * JavaScript can never read it.
 */
const sessionBody = (user: UserDocument): SessionResponse => ({
  token: signAccessToken(user),
  user: {
    id: String(user._id),
    username: user.username,
    email: user.email,
    role: user.role,
  },
});

/**
 * The phone an Android sign-in comes from, put on `res.locals.appDevice` by
 * the app's routes (routes/app.route.ts). Its absence means the website.
 */
export interface AppSessionDevice {
  /** The public half of the phone's keystore key: base64 SPKI, P-256. */
  publicKey: string;
  name: string;
  installId: string;
}

const appDeviceOf = (res: Response): AppSessionDevice | undefined =>
  (res.locals as { appDevice?: AppSessionDevice }).appDevice;

/** The app's session: the same body as the website's, plus the refresh token, which has no cookie to travel in. */
const appSessionBody = (user: UserDocument, issued: { token: string; expiresAt: Date }): AppSessionResponse => ({
  ...sessionBody(user),
  refreshToken: issued.token,
  refreshExpiresAt: issued.expiresAt.toISOString(),
});

/** How a session came to be started, for its security event. */
export type SignInMethod = 'password' | 'google' | 'two_step' | 'signup';

/**
 * Starts a session: a new refresh family plus a fresh access token.
 *
 * For the website the refresh token goes into the httpOnly cookie. For the
 * Android app it is returned in the body, bound to the phone's key, and the
 * app keeps it encrypted with the Android keystore.
 */
export const startSession = async (
  req: DeviceRequest & SecurityRequest,
  res: Response,
  user: UserDocument,
  method: SignInMethod
): Promise<SessionResponse | AppSessionResponse> => {
  const signedIn = (newBrowser: boolean): void =>
    securityEvent(req, 'auth.signin.success', {
      userId: String(user._id),
      email: user.email,
      extra: { method, new_browser: newBrowser },
    });
  // The language the site was being read in, for what is sent to this account
  // later. Only when the request names one: the app does not, yet.
  const language = requestedLanguage(req);
  if (language && user.language !== language) {
    await User.updateOne({ _id: user._id }, { $set: { language } });
    user.language = language;
  }
  const device = appDeviceOf(res);
  if (device) {
    const issued = await issueRefreshToken(user._id, undefined, {
      client: 'android',
      deviceKey: device.publicKey,
      deviceName: device.name,
    });
    signedIn(await noteDevice(req, res, user, { installId: device.installId, deviceName: device.name }));
    return appSessionBody(user, issued);
  }
  const { token: refresh } = await issueRefreshToken(user._id);
  setRefreshCookie(res, refresh);
  // A browser this account has not been signed in from: its owner is told.
  signedIn(await noteDevice(req, res, user));
  return sessionBody(user);
};

/** Promotes accounts listed in ADMIN_EMAILS, so the deployment keeps its admin. */
export const applyAdminBootstrap = async (user: UserDocument, req?: SecurityRequest): Promise<UserDocument> => {
  if (user.role !== 'admin' && config.adminEmails.includes(user.email.toLowerCase())) {
    user.role = 'admin';
    await user.save();
    securityEvent(req, 'admin.role.granted', { userId: String(user._id), email: user.email, reason: 'admin_emails' });
  }
  return user;
};

function generateOTP(): string {
    // crypto.randomInt is uniform and unpredictable, unlike Math.random.
    return crypto.randomInt(100000, 1000000).toString();
}

// Over Gmail's web API where the SMTP ports are blocked, as on Render's free
// plan; see utils/mailer.ts.
async function sendEmail(email: string, mail: Email): Promise<void> {
    await sendMail({ to: email, subject: mail.subject, text: mail.text, html: mail.html });
}

const inFlightMail = new Set<Promise<void>>();

/**
 * Sends without making the caller wait.
 *
 * Awaiting delivery would undo the uniform messages: the paths that have mail
 * to send take an SMTP round trip - hundreds of milliseconds - and the paths
 * that do not answer immediately. Identical wording with a stopwatch attached
 * is still an oracle, so the response goes out first and delivery follows
 * behind it. A failure is then only visible in the log, which is the right
 * place for it: whether a particular address could be reached is not something
 * the caller is entitled to know.
 */
const dispatchEmail = (email: string, mail: Email): void => {
    const sending: Promise<void> = new Promise<void>((resolve) => {
        // Deferred to the next turn so that not even building the transport
        // runs before the response is written: inline, its few milliseconds
        // would be the one remaining difference between the path that sends
        // and the path that does not.
        setImmediate(() => resolve(sendEmail(email, mail)));
    })
        .catch((err: unknown) => {
            log.error({ err }, 'Failed to send mail');
        })
        .finally(() => inFlightMail.delete(sending));

    inFlightMail.add(sending);
};

/**
 * Resolves once every detached send has settled.
 *
 * A test seam, and the only way to assert on mail that deliberately outlives
 * the response which triggered it.
 */
export const mailSettled = async (): Promise<void> => {
    await Promise.all([...inFlightMail]);
};

/**
 * Issues a one-time code, for signing up or for resetting a password.
 *
 * Every outcome within a purpose answers with the same sentence, so the reply
 * says nothing about whether the address is known here.
 */
export const sendOtp = async (
    req: Request<unknown, unknown, SendOtpBody>,
    res: Response
): Promise<void> => {
    try {
        const username = req.body.username;
        const email = req.body.email;
        const purpose = req.body.purpose;

        // A fault in our configuration, not a fact about this address: every
        // caller gets the same 500, so it reveals nothing.
        if (!mailConfigured()) {
            log.error('SMTP credentials missing; cannot send a code');
            res.status(500).json({ message: t(req, 'Email service not configured', 'ই-মেইল পাঠানোর ব্যবস্থা চালু নেই') });
            return;
        }

        if (purpose === 'register') {
            // Handle availability is not a secret - usernames are printed on
            // every listing, and a sign-up form that will not say a name is
            // taken is unusable. The address is a different matter.
            //
            // The guard also matters because `findOne({ username: undefined })`
            // strips the key and matches the first user in the collection, which
            // would report a missing username as taken.
            if (username && (await User.findOne({ username: String(username) }))) {
                res.status(400).json({
                    message: t(req, 'Username already taken, try another.', 'এই ইউজারনেমটি আগেই নেওয়া হয়েছে, অন্য একটি চেষ্টা করুন।'),
                });
                return;
            }

            if (await User.findOne({ email: String(email) })) {
                // The same sentence a free address gets. Rather than issue a
                // code that could not be used anyway, tell the owner of the
                // address that somebody tried: useful to them, useless to
                // anyone else.
                dispatchEmail(email, alreadyRegisteredEmail()(languageOf(req)));
                res.json({ message: say(req, REGISTER_CODE_SENT) });
                return;
            }
        } else if (!(await User.findOne({ email: String(email) }))) {
            // A reset - or a request that named no purpose at all - for an
            // address with no account. No code, no mail, and the same sentence
            // the owner of a real account would have seen. Answering anything
            // else here is also what would let this endpoint mail arbitrary
            // strangers on demand.
            log.info('Code requested for an address with no account');
            res.json({ message: say(req, RESET_CODE_SENT) });
            return;
        }

        const code = generateOTP();
        await issueCode(email, code);
        dispatchEmail(email, codeEmail(purpose === 'register' ? 'register' : 'reset', code)(languageOf(req)));
        securityEvent(req, 'auth.otp.sent', { email, extra: { purpose: purpose === 'register' ? 'register' : 'reset' } });

        res.json({ message: say(req, purpose === 'register' ? REGISTER_CODE_SENT : RESET_CODE_SENT) });
    } catch (error) {
        log.error({ err: error }, 'sendOtp failed');
        res.status(500).json({ message: say(req, SERVER_ERROR) });
    }
};

// Verify OTP
export const verifyOtp = async (
    req: Request<unknown, unknown, VerifyOtpBody>,
    res: Response
): Promise<void> => {
    const email = req.body.email;
    const code = req.body.code;
    if (!email || !code) {
        res.status(400).json({ message: t(req, 'Email and code required', 'ই-মেইল ও কোড দিন') });
        return;
    }
    try {
        // One message for a wrong code, an expired one, an address that was
        // never issued one, and one guessed at too many times.
        if (!(await consumeOtpAttempt(email, code))) {
            securityEvent(req, 'auth.otp.failure', { email, reason: 'invalid_code', extra: { step: 'verify' } });
            res.status(400).json({ message: say(req, INVALID_CODE) });
            return;
        }
        await markVerified(email);
        res.json({ message: t(req, 'OTP verified', 'কোড যাচাই হয়েছে') });
    } catch (error) {
        log.error({ err: error }, 'verifyOtp failed');
        res.status(500).json({ message: say(req, SERVER_ERROR) });
    }
};

// Signup with OTP verification
export const signup = async (
    req: Request<unknown, unknown, SignupBody>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const username = req.body.username;
    const email = req.body.email;
    const password = req.body.password;
    try {
        const weak = await newPasswordProblem(password, { email, username }, languageOf(req));
        if (weak) {
            res.status(400).json({ message: weak });
            return;
        }
        // Check OTP
        if (!(await hasVerifiedCode(email))) {
            res.status(400).json({
                message: t(req, 'Email not verified. Please verify OTP.', 'ই-মেইল যাচাই হয়নি। অনুগ্রহ করে কোড যাচাই করুন।'),
            });
            return;
        }
        // Not an enumeration oracle, unlike the checks in `sendOtp`: getting
        // this far needs a verified code for this address, and a code is only
        // ever issued to an address with no account. What it catches is the
        // race - an account created in the ten minutes since the code went out.
        const existingUser = await User.findOne({ $or: [{ username }, { email }] });
        if (existingUser) {
            if (existingUser.username === username) {
                res.status(409).json({ message: say(req, USERNAME_EXISTS) });
                return;
            }
            if (existingUser.email === email) {
                res.status(409).json({ message: say(req, EMAIL_EXISTS) });
                return;
            }
        }
        const hashedPassword = hashPassword(password);
        const newUser = new User ({username,email,password:hashedPassword});
        await newUser.save();
        await applyAdminBootstrap(newUser, req);
        await clearCode(email);
        await welcomeNewMember(newUser);
        await creditInvites(newUser);
        res.status(201).json(await startSession(req, res, newUser, 'signup'));
    } catch (error) {
        // Handle duplicate key error (in case of race condition)
        if (isDuplicateKeyError(error)) {
            if (error.keyPattern?.username) {
                res.status(409).json({ message: say(req, USERNAME_EXISTS) });
                return;
            }
            if (error.keyPattern?.email) {
                res.status(409).json({ message: say(req, EMAIL_EXISTS) });
                return;
            }
        }
        next(error);
    }
};

let dummyPasswordHash: string | undefined;

/**
 * A hash of a random string nobody will ever type, used to give the
 * unknown-account path the same cost as a wrong password. Computed on first use
 * rather than at import, so start-up does not pay for it, and at today's cost,
 * which is what every account's hash becomes as its owner signs in.
 */
const dummyHash = (): string =>
    (dummyPasswordHash ??= hashPassword(crypto.randomBytes(32).toString('hex')));

/**
 * Both ways of failing answer the same, and take the same time, so a failed
 * sign-in never reveals which addresses have accounts here.
 */
export const signin = async (
    req: Request<unknown, unknown, SigninBody>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const email = req.body.email;
    const password = req.body.password;
    try {
        // Locked after too many wrong passwords, whatever the password now.
        const wait = await minutesLocked(String(email));
        if (wait) {
            securityEvent(req, 'auth.lockout', { email, reason: 'locked' });
            res.status(429).json({
                message: t(
                    req,
                    `Too many wrong passwords. Try again in ${wait} ${wait === 1 ? 'minute' : 'minutes'}, or reset your password.`,
                    `অনেকবার ভুল পাসওয়ার্ড দেওয়া হয়েছে। ${bnDigits(wait)} মিনিট পরে আবার চেষ্টা করুন, অথবা পাসওয়ার্ড রিসেট করুন।`
                ),
            });
            return;
        }

        const validUser = await User.findOne({ email: String(email) });

        // Compare against a throwaway hash when there is no such account. The
        // work is pointless except that it costs what a real compare costs:
        // returning early here would answer, in the timing, the question the
        // single message exists to refuse.
        const storedHash = validUser?.password ?? dummyHash();
        const validPassword = bcryptjs.compareSync(password, storedHash);

        if (!validUser || !validPassword) {
            // The reason stays in the log; the caller gets the one message.
            securityEvent(req, 'auth.signin.failure', {
                email,
                ...(validUser ? { userId: String(validUser._id), reason: 'bad_password' } : { reason: 'unknown_user' }),
            });
            if (await recordFailure(String(email))) {
                securityEvent(req, 'auth.lockout', { email, reason: 'too_many_failures' });
            }
            next(errorHandler(401, say(req, INVALID_CREDENTIALS)));
            return;
        }
        await clearFailures(String(email));
        // A hash from before the cost went up is made again now, while the
        // password is at hand.
        await upgradeHashIfNeeded(validUser, password, (hash) =>
            User.updateOne({ _id: validUser._id }, { $set: { password: hash } })
        );

        // Two-step sign-in: the password is right, but the session waits for
        // the code sent to the account's address.
        if (validUser.twoFactor) {
            const challenge = await beginTwoStep(validUser, languageOf(req));
            if (!challenge) {
                res.status(503).json({ message: signinCodesUnavailable(req) });
                return;
            }
            res.status(200).json(challenge);
            return;
        }

        await applyAdminBootstrap(validUser, req);
        res.status(200).json(await startSession(req, res, validUser, 'password'));
    } catch (error){
        next(error);
    }
}

/**
 * The second step of a sign-in, for an account with two-step sign-in on: a
 * code to the account's address. Null when e-mail is not set up, since the
 * code could not arrive. Shared by password and Google sign-in.
 */
export const beginTwoStep = async (
    user: { email: string },
    language: Language = 'en'
): Promise<TwoFactorChallenge | null> => {
    if (!mailConfigured()) {
        log.error('Two-step sign-in needs e-mail, which is not configured');
        return null;
    }
    const code = generateOTP();
    await issueCode(user.email, code, 'signin');
    dispatchEmail(user.email, codeEmail('signin', code)(language));
    return {
        twoFactor: true,
        sentTo: maskEmail(user.email),
        message: inLanguage(
            language,
            'Enter the 6-digit code we sent to your e-mail.',
            'আপনার ই-মেইলে পাঠানো ৬ সংখ্যার কোডটি লিখুন।'
        ),
    };
};

/** The answer when a two-step sign-in's code cannot be sent. */
export const signinCodesUnavailable = (req: Parameters<typeof languageOf>[0]): string =>
    t(
        req,
        'Sign-in codes cannot be sent right now. Please try again later.',
        'এখন সাইন-ইন কোড পাঠানো যাচ্ছে না। কিছুক্ষণ পরে আবার চেষ্টা করুন।'
    );

/** "r•••@gmail.com": enough to recognise one's own address, not to read it. */
export const maskEmail = (email: string): string => {
    const [name = '', domain = ''] = email.split('@');
    return `${name.slice(0, 1)}•••@${domain}`;
};

/**
 * The second step of a two-step sign-in: the code from the e-mail.
 *
 * A code is only issued after the right password, so the code and the address
 * together stand for both. Five wrong tries discard it, as with every code.
 */
export const verifySignin = async (
    req: Request<unknown, unknown, VerifyOtpBody>,
    res: Response,
    next: NextFunction
): Promise<void> => {
    const { email, code } = req.body;
    try {
        if (!(await consumeOtpAttempt(email, code, 'signin'))) {
            // The password was right, or there would be no code: a wrong one
            // here may be somebody holding a stolen password.
            securityEvent(req, 'auth.2fa.failure', { email, reason: 'invalid_code' });
            res.status(400).json({ message: say(req, INVALID_CODE) });
            return;
        }
        await clearCode(email, 'signin');

        const user = await User.findOne({ email: String(email) });
        if (!user) {
            securityEvent(req, 'auth.2fa.failure', { email, reason: 'unknown_user' });
            res.status(400).json({ message: say(req, INVALID_CODE) });
            return;
        }
        securityEvent(req, 'auth.2fa.success', { userId: String(user._id), email });
        await applyAdminBootstrap(user, req);
        res.status(200).json(await startSession(req, res, user, 'two_step'));
    } catch (error) {
        next(error);
    }
};

/**
 * Whether a password would be accepted, so the sign-up form can say so before
 * a code is sent - rather than after the person has fetched it from their
 * inbox. The same check the handlers that set a password make.
 */
export const passwordCheck = async (
    req: Request<unknown, unknown, { password: string; email?: string; username?: string }>,
    res: Response
): Promise<void> => {
    const { password, email, username } = req.body;
    const message = await newPasswordProblem(password, { email, username }, languageOf(req));
    res.json({ ok: !message, problems: passwordProblems(password, { email, username }), message });
};

// Forgot password: send OTP (reuse sendOtp), verify OTP (reuse verifyOtp), then reset password
export const resetPassword = async (
    req: Request<unknown, unknown, ResetPasswordBody>,
    res: Response
): Promise<void> => {
    const email = req.body.email;
    const otp = req.body.otp;
    const newPassword = req.body.newPassword;
    if (!email || !otp || !newPassword) {
        res.status(400).json({ message: t(req, 'All fields required', 'সব ঘর পূরণ করুন') });
        return;
    }
    // Before the code is spent: a refused password should not cost an attempt.
    const weak = await newPasswordProblem(newPassword, { email }, languageOf(req));
    if (weak) {
        res.status(400).json({ message: weak });
        return;
    }
    // Counted against the same record as `verifyOtp`: the two endpoints check
    // one code between them, so five tries is five tries whichever is used.
    if (!(await consumeOtpAttempt(email, otp))) {
        securityEvent(req, 'auth.otp.failure', { email, reason: 'invalid_code', extra: { step: 'reset' } });
        res.status(400).json({ message: say(req, INVALID_CODE) });
        return;
    }
    const user = await User.findOne({ email: String(email) });
    if (!user) {
        // Unreachable in practice, since a code is only issued to an address
        // that has an account - but if the account went away in the meantime,
        // that is still not news the caller gets to hear.
        res.status(400).json({ message: say(req, INVALID_CODE) });
        return;
    }
    user.password = hashPassword(newPassword);
    // An account made through Google has a password of its own from now on.
    user.passwordSet = true;
    await user.save();
    await clearCode(email);

    // Anyone already signed in with the old password is signed out: a reset is
    // the usual response to a suspected compromise.
    const ended = await revokeAllForUser(user._id);
    clearRefreshCookie(res);
    securityEvent(req, 'auth.password.reset', { userId: String(user._id), email, extra: { sessions_ended: ended } });

    res.json({ message: t(req, 'Password reset successful', 'পাসওয়ার্ড রিসেট হয়েছে') });
};

/**
 * The two refusals worth an event: a token used twice, which revokes its whole
 * family, and an Android token presented without its phone's signature. An
 * expired or unknown one is how sessions normally end.
 */
const refreshRejected = (req: Request, reason: RotationFailureReason): void => {
  if (reason === 'reused') securityEvent(req, 'session.refresh.reuse_detected', { reason });
  else if (reason === 'device') securityEvent(req, 'session.refresh.device_mismatch', { reason });
};

/**
 * Exchanges the refresh cookie for a new access token and a rotated refresh
 * token. Every failure answers the same way, so a caller learns nothing about
 * whether a token was unknown, expired, revoked or replayed.
 */
export const refresh: RequestHandler = async (req, res, next) => {
  try {
    const presented = readRefreshCookie(req);
    const result = await rotateRefreshToken(presented, { client: 'web' });

    if (!result.ok) {
      clearRefreshCookie(res);
      log.info({ reason: result.reason }, 'Refresh rejected');
      refreshRejected(req, result.reason);
      res.status(401).json({ message: say(req, SESSION_EXPIRED) });
      return;
    }

    const user = await User.findById(result.userId);
    if (!user) {
      // The account went away between issuing and refreshing.
      await revokeFamily(result.family);
      clearRefreshCookie(res);
      res.status(401).json({ message: say(req, SESSION_EXPIRED) });
      return;
    }

    setRefreshCookie(res, result.token);
    res.status(200).json(sessionBody(user));
  } catch (error) {
    next(error);
  }
};

/**
 * Signs out every other device the account is signed in on, keeping this
 * one: for a lost phone, or a sign-in alert the owner does not recognise.
 */
export const logoutOthers: RequestHandler = async (req, res, next) => {
  try {
    const user = await User.findById(actingUser(req).id, { _id: 1 });
    if (!user) {
      res.status(404).json({ message: say(req, ACCOUNT_NOT_FOUND) });
      return;
    }
    const ended = await revokeOtherSessions(user._id, readRefreshCookie(req));
    securityEvent(req, 'session.logout_others', { extra: { sessions_ended: ended } });
    res.status(200).json({
      message: loggedOutOthers(req, ended),
      ended,
    });
  } catch (error) {
    next(error);
  }
};

/** Ends the session that presented the cookie, and clears it. */
export const logout: RequestHandler = async (req, res, next) => {
  try {
    const presented = readRefreshCookie(req);

    if (presented) {
      const stored = await RefreshToken.findOne({ tokenHash: hashToken(presented) });
      if (stored) await revokeFamily(stored.family);
    }

    clearRefreshCookie(res);
    // Always 204, whether or not there was a session to end.
    res.status(204).end();
  } catch (error) {
    next(error);
  }
};

// ------------------------------------------------------------------ Android app
//
// The app has no cookie jar, so its refresh token travels in the request body,
// and every refresh is signed with a key in the phone's keystore. These
// endpoints accept only Android tokens, and the website's only website tokens.

/** The path the app signed: the API prefix and all, without a query. */
const signedPath = (req: Request): string => `${req.baseUrl}${req.path}`;

/** Exchanges an Android refresh token, signed by its phone, for a new session. */
export const appRefresh: RequestHandler = async (req, res, next) => {
  try {
    const { refreshToken } = req.body as AppRefreshBody;
    const result = await rotateRefreshToken(refreshToken, {
      client: 'android',
      provesDevice: (deviceKey) =>
        verifyDeviceSignature({
          deviceKey,
          signature: req.get('x-device-signature'),
          timestamp: req.get('x-device-timestamp'),
          method: req.method,
          path: signedPath(req),
          refreshToken,
        }),
    });

    if (!result.ok) {
      log.info({ reason: result.reason }, 'App refresh rejected');
      refreshRejected(req, result.reason);
      res.status(401).json({ message: say(req, SESSION_EXPIRED) });
      return;
    }

    const user = await User.findById(result.userId);
    if (!user) {
      await revokeFamily(result.family);
      res.status(401).json({ message: say(req, SESSION_EXPIRED) });
      return;
    }

    res.status(200).json(appSessionBody(user, result));
  } catch (error) {
    next(error);
  }
};

/** Ends the app session that presents this token. Always 204, like the website's. */
export const appLogout: RequestHandler = async (req, res, next) => {
  try {
    const { refreshToken } = req.body as AppRefreshBody;
    const stored = await RefreshToken.findOne({ tokenHash: hashToken(refreshToken), client: 'android' });
    if (stored) await revokeFamily(stored.family);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
};

/** Signs out every other device, keeping the phone that asks. */
export const appLogoutOthers: RequestHandler = async (req, res, next) => {
  try {
    const user = await User.findById(actingUser(req).id, { _id: 1 });
    if (!user) {
      res.status(404).json({ message: say(req, ACCOUNT_NOT_FOUND) });
      return;
    }
    const { refreshToken } = req.body as AppRefreshBody;
    const ended = await revokeOtherSessions(user._id, refreshToken);
    securityEvent(req, 'session.logout_others', { extra: { sessions_ended: ended } });
    res.status(200).json({
      message: loggedOutOthers(req, ended),
      ended,
    });
  } catch (error) {
    next(error);
  }
};
