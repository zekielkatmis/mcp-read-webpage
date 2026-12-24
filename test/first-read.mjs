// Reads one page with the settings of the environment and prints the result.
import { startServer } from "./helpers.mjs";

const server = await startServer();
const result = await server.read(process.argv[2] ?? "https://example.com/");
await server.stop();
console.log(`${result.seconds} s\n${result.text}`);
process.exitCode = result.isError ? 1 : 0;
