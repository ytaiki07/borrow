// Workers import a .wasm file as a compiled module; Bun imports it as the file's path.
declare module '*.wasm' {
  const module: WebAssembly.Module | string
  export default module
}
