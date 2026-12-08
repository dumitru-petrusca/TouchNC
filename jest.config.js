/** @type {import('ts-jest').JestConfigWithTsJest} **/
export default {
  // testEnvironment: "node",
  testEnvironment: "jsdom",
  testPathIgnorePatterns: ["/node_modules/", "/dist/", "/e2e/"],
  transform: {
    "^.+.tsx?$": ["ts-jest",{}],
  },
};
