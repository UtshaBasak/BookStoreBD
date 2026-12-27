/**
 * Chrome's debugging port, from the command line. Only a real port number is
 * accepted, so nothing else can end up in the address the scripts connect to.
 */
export const debuggingPort = (value, usage) => {
  const port = /^\d{1,5}$/.test(value ?? '') ? Number(value) : 0;
  if (port < 1 || port > 65535) {
    console.error(`usage: ${usage}`);
    process.exit(1);
  }
  return port;
};
