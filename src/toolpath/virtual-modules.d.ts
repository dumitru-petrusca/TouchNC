// Inlined at bundle time by the rollup plugin in gulpfile.js: the manifold-3d WASM binary, base64 encoded.
// Inlining avoids fetching a separate .wasm file, which does not work from file:// (Electron).
declare module 'virtual:manifold-wasm' {
  const wasmBase64: string;
  export default wasmBase64;
}
