// #555: one POSIX shell word for a path in a command a person is told to run: single-quoted, each `'` written as `'\''`.
export const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
