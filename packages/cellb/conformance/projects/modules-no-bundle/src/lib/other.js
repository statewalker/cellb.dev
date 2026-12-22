// Another module of the project, in a subdirectory: its own `import.meta`.
export const meta = import.meta;
export const metaOf = () => import.meta;
// A computed `import()` here resolves against this module's name.
export const importHere = (specifier) => import(specifier);
