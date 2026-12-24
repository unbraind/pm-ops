# Release-hook shell subset

<!-- Generated from release-shell-constructs.ts. -->

Preparation, heading-date verification, and the participating workflow audit use this shell subset.
A refusal identifies the construct, owning hook, and its character offset. This is a static audit, not a shell.

| Class | Syntax | Decision |
| --- | --- | --- |
| `command` | Simple commands, leading scalar assignments and literal command names | Supported. Context-changing builtins and dynamic command selection require a committed script. |
| `list` | &&, \|\|, ; and logical newlines | Supported. An executable backslash-newline joins the commands' physical lines. |
| `pipeline` | Ordinary pipeline stages and modeled output filters | Supported. Pipeline ends are distinct from inherited streams. A stage redirecting stdin cuts off incoming notes output. Redirected compound stages are refused. |
| `redirect` | Simple file and descriptor redirects | Supported with a classified destination. An unresolved file destination or a copy from a closed or unproved descriptor prevents notes output proof even if a later redirect restores stdout. Duplications follow earlier redirects. A move onto itself preserves the stream. An unresolved redirect-only command and persistent exec inside a redirected group are refused. |
| `word` | Literal, escaped, single-quoted and double-quoted words | Supported. Quoted braces and expansion text in single quotes are data. |
| `scalar` | Plain variables and scalar parameter expansions | Supported as data in operands with a provable boundary. Release selectors and control options stay literal. |
| `invocation` | Direct generator or modeled Node, npm, pnpm and Bun invocation | Supported with literal executable and script selection and the modeled argument separators. Diagnostics for forwarded commands identify the source of the command token. |
| `control` | Modeled conditionals, loop lists and unredirected compound pipeline stages | Supported where the release reader can establish control flow. The initial if condition runs before branch selection. Exit, return and exec with a command can stop later commands in the same shell, even when the exec operand is a wrapper with no child. Commandless exec changes descriptors for subsequent commands in the same shell. A notes renderer that may be skipped is not proof of output. |
| `conditional` | Bash [[ expression ]] tests, including the =~ regex operand | Supported. Conditional operands do not undergo brace expansion, globbing, or word splitting. Internal operators are not shell command boundaries. Grouping parentheses may touch neighboring words without splitting regex or glob patterns. |
| `evaluator` | Literal eval or shell -c bodies | Checked recursively using the executing shell. Eval inherits its enclosing shell. A participating eval body cannot replace the audited shell with exec or change its persistent descriptors. Unresolved or unsupported evaluator arguments are refused. |
| `braceExpansion` | Unquoted brace expansion, including nested groups or empty alternatives | Refused. Quote brace text when it is data. |
| `arrayExpansion` | Shell arrays and array parameter expansions, including quoted operands | Refused in changelog and notes hooks. The publish workflow audit can accept arrays only when its separate argument reader proves the effective flags. |
| `groupedPipelineRedirect` | Redirects in or on a compound pipeline stage | Literal commandless exec redirects can persist inside their stage. Other grouped redirects require a committed script. |
| `shellMode` | Shell modes and builtin changes | Unmodeled changes are refused. Bash-only launch flags and named options such as pipefail require an explicit Bash evaluator. Top-level npm hook options still use the npm shell probe. |
| `opaque` | Background execution, malformed tokens, process substitution and other opaque syntax | Refused in hook rewriting when the shell reader cannot classify their effect. Workflow publication also uses its binding-aware verifier for Bash syntax it already models. |
