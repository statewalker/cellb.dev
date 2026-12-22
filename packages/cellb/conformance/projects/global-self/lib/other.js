// Another module of the project sees the same `self`.
export const fromAnotherModule = () => ({ type: typeof self, isGlobal: self === globalThis });
