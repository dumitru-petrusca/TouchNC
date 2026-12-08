/** @type {import('ts-jest').JestConfigWithTsJest} **/
export default {
  // testEnvironment: "node",
  testEnvironment: "jsdom",
  testPathIgnorePatterns: ["/node_modules/", "/dist/"],
  transform: {
    "^.+.tsx?$": ["ts-jest",{}],
  },
};
