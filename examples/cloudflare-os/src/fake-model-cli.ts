// Starts the scripted model and prints its URL, for a model added by hand in the Workshop's
// settings (provider Ollama, that URL, no key). Ctrl-C stops it.
import { fakeModel } from "./fake-model.ts";

const model = await fakeModel();
console.log(`scripted model at ${model.url}`);
process.on("SIGINT", () => void model.close().then(() => process.exit(0)));
