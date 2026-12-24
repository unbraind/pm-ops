/** An argument and its origin in the shell scanner's input. */
export interface NpmArgument {
    value: string;
    argumentIndex: number;
    unresolved?: boolean;
    maySplit?: boolean;
}
/** The option validators supplied by npm's configuration package. */
type Types = Record<string, unknown>;
type Shorthands = Record<string, string[]>;
type Abbreviations = Record<string, string | undefined>;
interface Nopt {
    lib: {
        resolveShort(word: string, short: Abbreviations, long: Abbreviations, options: {
            shorthands: Shorthands;
        }): string[] | null | undefined;
    };
    clean(data: Record<string, unknown>, types: Types): void;
    (types: Types, shorthands: Shorthands, args: string[], slice: number): {
        argv: {
            remain: string[];
        };
        yes?: boolean | null;
        package?: string[];
        call?: string;
    };
}
/** Use the same shorthand expansion and value cleaning as npm. */
export declare const npmNopt: Nopt;
/** Apply npx's own rewrites before npm parses the forwarded args. */
export declare function npxFrontend(args: NpmArgument[]): NpmArgument[];
/** A canonical npm option and its value before type cleaning. */
export interface NpmOption {
    key: string;
    value: string | boolean | number | null;
    argumentIndex: number;
}
/** Keep original token identities while using npm's shorthand, type and operand rules. */
export declare function parseNpmArgv(args: NpmArgument[]): {
    positional: NpmArgument[];
    options: NpmOption[];
    ambiguous: boolean;
    yes?: boolean | null;
    packages: string[];
    call?: NpmArgument;
};
/** Split npm's own configuration and verb from positional arguments and exec argv. */
export declare function classifyNpmArgv(program: "npm" | "npx", words: NpmArgument[]): {
    positional: NpmArgument[];
    options: NpmOption[];
    ambiguous: boolean;
    yes?: boolean | null;
    packages: string[];
    call?: NpmArgument;
    verb: NpmArgument | undefined;
    name: string | undefined;
    child: NpmArgument[] | undefined;
};
export {};
//# sourceMappingURL=npm-argv.d.ts.map