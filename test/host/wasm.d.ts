// workerd imports a .wasm file as a compiled module.
declare module '*.wasm' {
  const module: WebAssembly.Module | string
  export default module
}
