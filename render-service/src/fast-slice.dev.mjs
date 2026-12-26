// Only for `npm run dev`, which runs the .ts files as they are: a worker thread
// doesn't get tsx's TypeScript loader from its parent (Node 20 can't load the
// .ts file at all), so switch it on here first. Built code never uses this.
import { register } from "tsx/esm/api";

register();
await import("./fast-slice.ts");
