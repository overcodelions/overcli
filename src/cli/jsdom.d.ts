// jsdom ships no types, and src/cli's tests use it only to boot the org
// console's script (console.dom.test.ts).
declare module 'jsdom';
