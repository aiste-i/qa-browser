import { fixture } from "../test/fixture.mjs";

const server = await fixture();
process.stdout.write(JSON.stringify({ url: server.origin }) + "\n");
