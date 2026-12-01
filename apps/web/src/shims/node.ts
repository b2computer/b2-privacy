// What the web wallet gives b2-core for the Node modules it imports. None of
// these are reached in the app: the vault helper runs through the WebAssembly
// transport, state and caches live in IndexedDB, and the prover URL is a
// literal loopback address answered in the page.
const unavailable = (name: string) => () => {
  throw new Error(`${name} is not available in the browser`);
};

export const spawn = unavailable("child_process.spawn");
export const fileURLToPath = () => "";
export const join = (...parts: string[]) => parts.join("/");
export const readFile = unavailable("fs.readFile");
export const writeFile = unavailable("fs.writeFile");
export const appendFile = unavailable("fs.appendFile");
export const rename = unavailable("fs.rename");
export const mkdir = unavailable("fs.mkdir");
export const rm = unavailable("fs.rm");
export const lookup = async () => [];
export default {};
