/** An argument and its origin in the shell scanner's input. */
export interface NpmArgument {
    value: string;
    argumentIndex: number;
    unresolved?: boolean;
    maySplit?: boolean;
}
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
    /** Whether an option before the first positional leaves its identity unproved. */
    leadingAmbiguous: boolean;
    endOfOptions: boolean;
    yes?: boolean | null;
    packages: string[];
    call?: NpmArgument;
};
/** Split npm's own configuration and verb from positional arguments and exec argv. */
export declare function classifyNpmArgv(program: "npm" | "npx", words: NpmArgument[]): {
    positional: NpmArgument[];
    options: NpmOption[];
    ambiguous: boolean;
    /** Whether an option before the first positional leaves its identity unproved. */
    leadingAmbiguous: boolean;
    endOfOptions: boolean;
    yes?: boolean | null;
    packages: string[];
    verb: NpmArgument | undefined;
    name: string | undefined;
    canonical: string | undefined;
    child: NpmArgument[] | undefined;
    childUnresolved: boolean;
    call: NpmArgument | undefined;
    conflictingCall: boolean;
};
//# sourceMappingURL=npm-argv.d.ts.map