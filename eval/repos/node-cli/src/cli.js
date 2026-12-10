/**
 * Run the greeter with command-line arguments (without the node/script prefix).
 * @param {string[]} argv
 * @returns {{ code: number, output: string }}
 */
export function run(argv) {
  const args = argv.slice();
  const nameIdx = args.indexOf("--name");
  const name = nameIdx >= 0 && args[nameIdx + 1] ? args[nameIdx + 1] : "world";
  return { code: 0, output: `Hello, ${name}!` };
}
