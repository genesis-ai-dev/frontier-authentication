export function compareBinaryVersions(a: unknown, b: unknown): number | undefined {
    const valid = (value: unknown): value is string =>
        typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
    if (!valid(a) || !valid(b)) { return undefined; }
    const right = b.split(".").map(Number);
    const left = a.split(".").map(Number);
    if (![...left, ...right].every(Number.isSafeInteger)) { return undefined; }
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) { return Math.sign(left[i] - right[i]); }
    }
    return 0;
}
