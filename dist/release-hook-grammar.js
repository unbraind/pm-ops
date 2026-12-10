/**
 * Lex the release-hook language without evaluating shell. Every input character
 * belongs to a literal word, a quoted value, a separator, or an unsupported
 * construct retained on its command. Source spans always refer to the input.
 */
import { basename } from "node:path";
import { commandName, conditionalPatternDepth, logicalShellSource, isCombinedOutputRedirect, isRedirectionSuffix, isShellConditionalToken, isShellEvaluator, recordShellRedirection, releaseHookCommand, shellRedirection, hasBraceExpansion, joinShellDescriptors, recordBraceExpansion, redirectShellDescriptors, releaseHookConstructProblem, releaseShellBuiltin, releaseShellExec, releaseShellTerminator, shellExpansionSplits, shellStream, unsupportedShellSemantics, unwrapShellBuiltin, } from "./shell-scan.js";
import { hasShellContinuation, isDoubleQuotedShellEscape, recordReleaseShellWord, inShellCasePattern, isReleaseCompoundStart, readShellCaseWord, readShellLogicalLine, shellCaseTerminator, unsupportedReleaseConstruct, UNSUPPORTED_RELEASE_HOOK, ReleaseShellSubsetError, unsupportedEvaluatorLaunchOption, unsupportedReleaseShellMode, } from "./release-shell-constructs.js";
const shellArrays = new WeakMap();
const parenthesisEdges = new WeakMap();
const problems = new WeakMap();
const unknownSyntax = new WeakMap();
const possibleGeneratorTargets = new WeakSet();
const variableReferences = new WeakMap();
const optionNames = new WeakMap();
const ripgrepConfigs = new WeakSet();
const originalArgCounts = new WeakMap();
const pipelineStages = new WeakSet();
const subshellCommands = new WeakSet();
const pipelineProducers = new WeakMap();
const followingOperators = new WeakMap();
const loopConditions = new WeakSet();
const iterationHeaders = new WeakSet();
const iterationValues = new WeakMap();
const unprovedIterationHeaders = new WeakSet();
const iterationScopes = new WeakMap();
const enclosingLoops = new WeakMap();
const continuedDescriptors = new WeakSet();
const BACKGROUND_OPERATOR = "Shell background or descriptor operator &";
const OPAQUE_PIPELINE = "Pipeline to an opaque executable";
const VARIABLE_REFERENCE = /^(?:\{[!#]?)?([A-Za-z_]\w*)/;
/** Return the producing command upstream of a supported output filter. */
export function releaseOutputProducer(command) {
    const producer = pipelineProducers.get(command);
    const problem = producer && problems.get(producer[0]);
    if (problem === OPAQUE_PIPELINE || problem === BACKGROUND_OPERATOR)
        refuseHook(problem);
    return producer ?? command;
}
/** Return the separator for an AND-list, fallback, or pipeline stage. */
export function followingReleaseOperator(command) {
    return followingOperators.get(command);
}
const compoundCloser = new Map([
    ["{", "}"], ["if", "fi"], ["while", "done"], ["until", "done"], ["for", "done"], ["select", "done"],
]);
const compoundEndings = new Set(compoundCloser.values());
/** Apply local and persistent redirects in execution order before tracing pipeline output. */
function releaseDescriptorStates(commands, unconditional) {
    const states = new Map();
    let inherited = new Map();
    let incomingPipe = false;
    for (const words of commands) {
        const outgoingPipe = followingReleaseOperator(words) === "pipe";
        let before = inherited;
        if (before && (incomingPipe || outgoingPipe)) {
            const stage = new Map(before);
            if (incomingPipe)
                stage.set(0, "pipe-in");
            if (outgoingPipe)
                stage.set(1, "pipe-out");
            before = stage;
        }
        const hasRedirect = words.some(shellRedirection);
        const after = before && hasRedirect ? redirectShellDescriptors(words, before) : before;
        states.set(words, after);
        if (inherited && hasRedirect && !isIsolatedReleaseCommand(words) && releaseShellExec(words) === "redirects") {
            unconditional ??= unconditionalReleaseCommands(commands);
            inherited = !after || unconditional.has(words) ? after : joinShellDescriptors(inherited, after);
        }
        incomingPipe = outgoingPipe;
    }
    return states;
}
/** Trace stdout redirects back through pipeline stages and enclosing shell lists. */
export function releaseCommandsWithHiddenStdout(commands, unconditional) {
    const states = releaseDescriptorStates(commands, unconditional);
    const hidden = new Set();
    const compounds = [];
    let hiddenPipeline = false;
    let inputRedirected = false;
    for (let index = commands.length - 1; index >= 0; index--) {
        const words = commands[index];
        const descriptors = states.get(words);
        const disconnectedPipe = followingReleaseOperator(words) === "pipe" && (hiddenPipeline || inputRedirected);
        const stdout = descriptors && shellStream(descriptors, 1);
        // A saved descriptor can point directly at inherited stdout and bypass the pipe.
        hiddenPipeline = stdout !== 1 && (stdout !== "pipe-out" || disconnectedPipe);
        inputRedirected = !descriptors || shellStream(descriptors, 0) !== "pipe-in";
        const controls = words.filter((word, position) => word.releaseKeyword || position === 0 && isReleaseIterationHeader(words))
            .map(word => word.value).reverse();
        if (hiddenPipeline || compounds.at(-1)?.hidden)
            hidden.add(words);
        for (const control of controls) {
            if (compoundEndings.has(control)) {
                const redirected = hiddenPipeline && words.some(shellRedirection);
                compounds.push({ end: control, hidden: redirected || disconnectedPipe || compounds.at(-1)?.hidden === true });
            }
            else if (compounds.length > 0 && compoundCloser.get(control) === compounds.at(-1).end)
                compounds.pop();
        }
    }
    return hidden;
}
/** Whether shell edits in this command are local to a pipeline stage or subshell. */
export function isIsolatedReleaseCommand(words) {
    return pipelineStages.has(words[0]) || subshellCommands.has(words[0]);
}
/** Whether the command belongs to the condition list of a while or until loop. */
export function isReleaseLoopCondition(words) {
    return loopConditions.has(words[0]);
}
/** Whether these words supply loop values without invoking a command. */
export function isReleaseIterationHeader(words) {
    return iterationHeaders.has(words[0]);
}
/** Exempt only headers whose body uses have been resolved. */
export function isProvedIterationHeader(words) {
    return isReleaseIterationHeader(words) && !unprovedIterationHeaders.has(words[0]);
}
/** Literal values a loop can pass to this word, including its literal affixes. */
export function releaseIterationValues(word) {
    return iterationValues.get(word) ?? [];
}
/** Find the nearest binding of a shell variable. */
function iterationBinding(scope, name) {
    while (scope && scope.name !== name)
        scope = scope.outer;
    return scope;
}
/** Keep the pre-exemption audit when an opaque construct can consume or edit a loop binding. */
function unproveIterations(scope) {
    for (let binding = scope; binding; binding = binding.outer)
        unprovedIterationHeaders.add(binding.header);
}
/** Check body commands that can mutate bindings or interpret words outside normal argv. */
function inspectIterationCommand(words, scope) {
    const assignments = [];
    const invocation = releaseHookCommand(words, undefined, assignments);
    for (const word of assignments) {
        const binding = iterationBinding(scope, word.value.split(/[+=]/, 1)[0]);
        if (binding)
            unprovedIterationHeaders.add(binding.header);
    }
    const [program, ...args] = releaseShellBuiltin(words) ?? [];
    if (iterationValues.has(invocation?.[0] ?? words[0]) || program?.value === "eval"
        || words.some(word => /^\d*<<<$/.test(shellRedirection(word)?.operator ?? "") || unknownSyntax.has(word) || shellArrays.has(word))) {
        unproveIterations(scope);
    }
    else if (program && /^(?:export|declare|typeset|local|readonly|unset|read|mapfile|readarray|getopts|let)$/.test(program.value)
        || program?.value === "printf" && args[0]?.value.startsWith("-v")) {
        if (args.some(word => word.unresolved || /^-[A-Za-z]*n[A-Za-z]*$/.test(word.value)))
            unproveIterations(scope);
        for (const word of args) {
            const binding = iterationBinding(scope, word.value.split(/[+=[]/, 1)[0]);
            if (binding)
                unprovedIterationHeaders.add(binding.header);
        }
    }
}
/** Find the outermost loop that can execute this command again. */
export function releaseLoopScope(words) {
    return enclosingLoops.get(words[0]);
}
/** Whether the shell joined source lines inside a descriptor redirection. */
export function isContinuedDescriptor(word) {
    return continuedDescriptors.has(word);
}
/** Return the first unsupported construct in the command. */
export function hookSyntaxProblem(words) {
    return words.map(word => problems.get(word)).find(problem => problem !== undefined);
}
/** Literal or indirect generator references, including opaque shell input. */
export function mentionsGenerator(word) {
    return word.value.includes("pm-changelog") || word.value.includes("dist/cli.js") || possibleGeneratorTargets.has(word);
}
/** Return the variable expanded by this word that is inherited from a script runner. */
export function inheritedVariable(word, bindings) {
    return variableReferences.get(word)?.find(name => bindings.has(name));
}
/** A fixed option name with a quoted, single-word dynamic value. */
export function literalOptionName(word) {
    return optionNames.get(word);
}
/** One actionable diagnostic across verification, preparation and continuation. */
export function refuseHook(construct) {
    if (construct.startsWith(UNSUPPORTED_RELEASE_HOOK + ":"))
        throw new Error(construct);
    throw new Error(construct + ". Use a direct pm-changelog invocation with literal option names and one date policy, or npm run <script> -- <args>.");
}
/** Describe a context the release manifest cannot represent. */
export function describeReleaseContextChange(construct) {
    return "Unsupported release hook context change " + construct + ". Run the generator from the root package directory";
}
/** Check that cat reads one here-document and redirects output only to literal files. */
function isCatHeredoc(words) {
    if (words[0]?.value !== "cat")
        return false;
    let inputs = 0;
    for (let index = 1; index < words.length; index++) {
        const redirect = shellRedirection(words[index]);
        if (!redirect)
            return false;
        const target = redirect.joined ? words[index] : words[++index];
        if (!target || (!redirect.joined && shellRedirection(target)))
            return false;
        if (redirect.operator === "<<" || redirect.operator === "<<-") {
            inputs++;
        }
        else if (!/^(?:\d*>[>|]?|&>>?)$/.test(redirect.operator)
            || target.unresolved || hasBraceExpansion(target) || problems.has(target))
            return false;
    }
    return inputs === 1;
}
const RIPGREP_ASSIGNMENT = /^RIPGREP_CONFIG_PATH\+?=/;
// Each entry in these tables takes a value, not merely an optional =value.
// rg(1): https://man.archlinux.org/man/extra/ripgrep/rg.1.en
/** Ripgrep options with separate or attached data operands. */
export const RG_SEARCH_VALUES = new Set([
    "-e", "--regexp", "-f", "--file", "--in", "--in0", "-g", "--glob", "-G", "--glob-not", "--iglob", "--pre-glob",
    "-t", "--type", "-T", "--type-not", "--type-add", "--type-clear", "--ignore-file",
    "-A", "--after-context", "-B", "--before-context", "-C", "--context", "-m", "--max-count", "-M", "--max-columns",
    "-d", "--max-depth", "--maxdepth", "--max-filesize", "--max-bytes", "-j", "--threads", "-E", "--encoding",
    "-r", "--replace", "--engine", "--sort", "--sortr", "--color", "--colors", "--path-separator",
    "--context-separator", "--field-match-separator", "--field-context-separator",
    "--dfa-size-limit", "--regex-size-limit", "--hyperlink-format", "--generate",
]);
// git-grep(1): https://git-scm.com/docs/git-grep
/** Git grep options with separate or attached data operands. */
export const GIT_GREP_VALUES = new Set([
    "-e", "-f", "-A", "--after-context", "-B", "--before-context", "-C", "--context",
    "-m", "--max-count", "--max-depth", "--threads", "--parent-basename",
]);
/** Git global switches that do not execute a helper. */
export const GIT_SEARCH_GLOBAL_SWITCHES = new Set(["--no-pager", "-P", "--no-replace-objects", "--literal-pathspecs"]);
const PLAIN_DATA_COMMANDS = new Set(["grep", "egrep", "fgrep", "echo"]);
/** Identify search data without granting a tool any additional execution switches. */
function searchDataWords(args, values) {
    const data = new Set();
    for (let index = 0; index < args.length; index++) {
        const word = args[index];
        const { value } = word;
        if (value === "--" && !word.unresolved) {
            for (const operand of args.slice(index + 1))
                data.add(operand);
            break;
        }
        if (!value.startsWith("-") || value === "-") {
            data.add(word);
        }
        else if (value.startsWith("--")) {
            const [option] = value.split("=", 1);
            if (values.has(option)) {
                if (option !== value)
                    data.add(word);
                else if (args[index + 1])
                    data.add(args[++index]);
            }
            else if (option === value && /^(?:--pre|--hostname-bin|--open-files-in-pager)$/.test(option)) {
                index++;
            }
        }
        else {
            for (let offset = 1; offset < value.length; offset++) {
                if (value[offset] === "O" && values === GIT_GREP_VALUES)
                    break;
                if (!values.has("-" + value[offset]))
                    continue;
                if (offset + 1 < value.length)
                    data.add(word);
                else if (args[index + 1])
                    data.add(args[++index]);
                break;
            }
        }
    }
    return data;
}
/** Narrowly identify arguments whose spelling does not bind or expose a variable. */
function configNameData(words) {
    const [program, ...args] = releaseHookCommand(words) ?? [];
    if (!program || program.unresolved)
        return new Set();
    if (PLAIN_DATA_COMMANDS.has(program.value)
        || program.value === "printf" && !args[0]?.unresolved && !args[0]?.value.startsWith("-v")) {
        return new Set(args);
    }
    if (program.value === "rg")
        return searchDataWords(args, RG_SEARCH_VALUES);
    if (program.value === "git") {
        let index = 0;
        while (args[index] && !args[index].unresolved && GIT_SEARCH_GLOBAL_SWITCHES.has(args[index].value))
            index++;
        if (args[index]?.value === "grep" && !args[index].unresolved)
            return searchDataWords(args.slice(index + 1), GIT_GREP_VALUES);
    }
    return new Set();
}
/** Whether the hook can load external ripgrep options from its text or environment. */
export function releaseHookUsesRipgrepConfig(words) {
    if (ripgrepConfigs.has(words[0]))
        return true;
    const originalCount = originalArgCounts.get(words[0]);
    if (originalCount === undefined)
        return mentionsRipgrepConfig(words, 0);
    // Runner-supplied argv retains its opaque transport boundary.
    return words.slice(originalCount).some(word => word.value.includes("RIPGREP_CONFIG_PATH"));
}
/** Find a config assignment written to an environment file rather than printed as data. */
function writesRipgrepConfig(words, heredoc) {
    return words.some((word, index) => {
        const redirect = shellRedirection(word);
        if (!redirect || !/^(?:\d*>[>|]?|&>>?|\d*<>)$/.test(redirect.operator))
            return false;
        const target = redirect.joined ? word.value.slice(redirect.operator.length) : words[index + 1]?.value;
        if (!target)
            return false;
        // Keep an explicit redirection to the named config path conservative.
        if (/^(?:\$\{?)?RIPGREP_CONFIG_PATH\}?$/.test(target))
            return true;
        const [program, ...args] = releaseHookCommand(words) ?? [];
        if (program?.value === "cat" && heredoc && /^RIPGREP_CONFIG_PATH\+?=/m.test(heredoc.value))
            return true;
        return (program?.value === "echo" || program?.value === "printf") && args.some(arg => RIPGREP_ASSIGNMENT.test(arg.value));
    });
}
/** Exclude only known data operands and recursively inspect literal evaluator source. */
function mentionsRipgrepConfig(words, depth, heredoc) {
    const hints = words.filter(word => word.value.includes("RIPGREP_CONFIG_PATH"));
    if (!hints.length && !heredoc?.value.includes("RIPGREP_CONFIG_PATH"))
        return false;
    if (writesRipgrepConfig(words, heredoc))
        return true;
    const data = configNameData(words);
    const source = releaseEvaluatorLaunch(words)?.source;
    if (hints.some(word => !data.has(word) && !source?.words.includes(word)))
        return true;
    if (!source || !hints.some(word => source.words.includes(word)))
        return false;
    return depth >= MAX_EVALUATOR_DEPTH || parseReleaseHook(source.body, "workflow", false, depth + 1).ripgrepConfig;
}
/** Split on unquoted shell list operators without executing or guessing dynamic payloads. */
export function parseReleaseHook(source, scope = "hook", inheritedRipgrepConfig = false, configDepth = 0, inheritedIteration) {
    const { text, offsets } = logicalShellSource(source);
    const heredocBodies = new Map();
    const commands = [];
    const spans = new WeakMap();
    const bindings = new Set();
    let words = [];
    const piped = new Set();
    const readCases = !unsupportedReleaseConstruct("case arms", scope);
    const cases = [];
    const loops = [];
    let subshellDepth = 0;
    let inSubshell = false;
    let conditional;
    const delimiters = [];
    /** Retain unsupported subshell commands for inspection without propagating their edits. */
    function finishCommand() {
        if (words.length > 0) {
            const outer = loops.at(-1)?.iteration ?? inheritedIteration;
            if (outer)
                iterationScopes.set(words[0], outer);
            for (const [index, word] of words.entries()) {
                if (word.quoted || !/^(?:while|until|for|select|do|done|if|then|elif|else|fi|\}|\{|!)$/.test(word.value))
                    break;
                const span = spans.get(word);
                if (text.slice(span.start, span.end) !== word.value)
                    break;
                if (/^(?:if|then|elif|else|fi|do|done|while|until|\{|\})$/.test(word.value)
                    || (word.value === "!" && !unsupportedReleaseConstruct("shell negation", scope)))
                    word.releaseKeyword = true;
                if (/^(?:while|until|for|select)$/.test(word.value)) {
                    const condition = word.value === "while" || word.value === "until";
                    let iteration = outer;
                    if (!condition) {
                        iterationHeaders.add(words[0]);
                        const variable = words[index + 1];
                        if (variable && !variable.quoted && /^[A-Za-z_]\w*$/.test(variable.value)) {
                            const keyword = words[index + 2];
                            const explicit = keyword?.value === "in" && !keyword.quoted;
                            if (keyword && !explicit)
                                unprovedIterationHeaders.add(words[0]);
                            const values = explicit ? words.slice(index + 3) : [];
                            const shadowed = iterationBinding(outer, variable.value);
                            if (shadowed)
                                unprovedIterationHeaders.add(shadowed.header);
                            if (values.some(value => value.unresolved && !iterationValues.has(value)))
                                unprovedIterationHeaders.add(words[0]);
                            iteration = { header: words[0], name: variable.value,
                                values: [...new Set(values.flatMap(value => iterationValues.get(value) ?? [value.value]))], outer };
                        }
                        else
                            unprovedIterationHeaders.add(words[0]);
                    }
                    loops.push({ head: word, condition, iteration });
                }
                if (word.value === "do" && loops.length)
                    loops.at(-1).condition = false;
                if (word.value === "done")
                    loops.pop();
            }
            if (outer)
                inspectIterationCommand(words, outer);
            if (loops.some(loop => loop.condition))
                loopConditions.add(words[0]);
            if (loops.length)
                enclosingLoops.set(words[0], loops[0].head);
            if (inSubshell) {
                subshellCommands.add(words[0]);
                if (!hookSyntaxProblem(words))
                    problems.set(words[0], "Shell grouping or substitution");
            }
            commands.push(words);
        }
        words = [];
        inSubshell = subshellDepth > 0;
    }
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        const inPattern = inShellCasePattern(cases.at(-1));
        if (inPattern && (ch === "(" || ch === "|" || ch === ")")) {
            if (ch === ")")
                cases[cases.length - 1] = "body";
            if (ch === "(")
                cases[cases.length - 1] = "pattern-data";
            i++;
            continue;
        }
        const armEnd = cases.at(-1) === "body" && ch === ";" ? shellCaseTerminator(text, i) : 0;
        if (armEnd) {
            finishCommand();
            cases[cases.length - 1] = "pattern";
            i += armEnd;
            continue;
        }
        if (!conditional && /^[;&|\n]$/.test(ch) && !isCombinedOutputRedirect(text, i)) {
            const next = i + 1;
            const operator = ch + (text[next] ?? "");
            const opener = words;
            if (words.length) {
                if (ch === "&" && operator !== "&&")
                    problems.set(words[0], BACKGROUND_OPERATOR);
                if (operator === "&&")
                    followingOperators.set(words, "and");
                if (ch === "|") {
                    followingOperators.set(words, operator === "||" ? "or" : "pipe");
                    if (operator !== "||")
                        piped.add(words);
                }
            }
            finishCommand();
            if (ch === "\n" && delimiters.length > 0) {
                let end = i + 1;
                for (const { value, stripTabs, expand, opener, commandIndex } of delimiters) {
                    const start = end;
                    const expandable = [];
                    while (end < text.length) {
                        const line = readShellLogicalLine(text, end, value => expand && hasShellContinuation(value));
                        end = line.end;
                        if ((stripTabs ? line.value.replace(/^\t+/, "") : line.value) === value)
                            break;
                        if (expand)
                            expandable.push(line.value);
                    }
                    const body = { value: text.slice(start, end), quoted: true, startsQuoted: true };
                    let executesBody = false;
                    for (let index = commandIndex; index < commands.length; index++) {
                        const stage = commands[index];
                        if (isShellEvaluator(commandName(stage) ?? ""))
                            executesBody = true;
                        if (!piped.has(stage))
                            break;
                    }
                    // Consume escaped backslashes too, so both checks see the next live marker.
                    const expandableText = expandable.join("\n").replace(/\\[\\$`]/g, "\0");
                    if (/[$`]/.test(expandableText))
                        unproveIterations(iterationScopes.get(opener[0]));
                    const evaluates = /\$\(|`/.test(expandableText);
                    if (evaluates || executesBody)
                        possibleGeneratorTargets.add(body);
                    const generatorText = mentionsGenerator(body) || /\b(?:npm|pnpm|bun)\s+run\b/.test(body.value);
                    if (executesBody || evaluates || (generatorText && !isCatHeredoc(opener))) {
                        problems.set(body, "Here-document with a possible generator command");
                        spans.set(body, { start, end });
                        commands.push([body]);
                    }
                    else
                        heredocBodies.set(opener, body);
                }
                delimiters.length = 0;
                i = end;
                continue;
            }
            i = /^(?:&&|\|[|&])$/.test(operator) ? next + 1 : i + 1;
            continue;
        }
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === "#") {
            const newline = text.indexOf("\n", i);
            i = newline < 0 ? text.length : newline;
            continue;
        }
        const start = i;
        const opensConditional = !conditional && !inPattern && isShellConditionalToken(text, start, "[[")
            && isReleaseCompoundStart(words);
        const closesConditional = conditional !== undefined && isShellConditionalToken(text, start, "]]");
        const inConditional = conditional !== undefined || opensConditional;
        const wordEnd = opensConditional || closesConditional ? start + 2 : text.length;
        const previous = words.at(-1);
        const destination = previous && shellRedirection(previous)?.joined === false;
        const startsQuoted = ch === "'" || ch === '"';
        let value = "";
        // Keep the position of quoted or escaped data without interpreting its braces.
        let unquoted = "";
        let quote = "";
        let problem;
        let arrayConstruct;
        let opaque;
        const edges = [];
        let quoted = false;
        let unresolved = false;
        let splits = false;
        let escapedDelimiter = false;
        let fixedName;
        const references = [];
        const iteration = loops.at(-1)?.iteration ?? inheritedIteration;
        let iterationUse;
        let expansions = 0;
        let patternDepth = 0;
        while (i < wordEnd) {
            const char = text[i];
            if (!quote && inPattern && char === ")")
                break;
            if (inConditional && !quote) {
                patternDepth = conditionalPatternDepth(patternDepth, char, unquoted.at(-1), conditional?.regex === true);
                if (patternDepth < 0) {
                    if (i === start) {
                        value = char;
                        i++;
                    }
                    break;
                }
            }
            // Redirection operators can contain characters that otherwise end a command.
            if (!quote && /[\s;&|]/.test(char)
                && (inConditional ? /\s/.test(char) && patternDepth === 0
                    : !(i === start && isCombinedOutputRedirect(text, i)) && !isRedirectionSuffix(text, start, i)))
                break;
            if (!inConditional && !quote && text.startsWith("<<", i) && !/^[0-9<]*$/.test(value))
                break;
            // A new operator ends an attached or separate destination. Keep the
            // characters of >>, <>, << and <<< together until the operand starts.
            if (!inConditional && !quote && i > start && (char === ">" || char === "<")
                && (destination || /^(?:\d*[<>]|&>)/.test(unquoted))
                && !(char === ">" ? /^(?:\d*[<>]|&>)$/.test(unquoted) : /^\d*<{1,2}$/.test(unquoted)))
                break;
            if (!inConditional && !quote && /[<>]/.test(char) && !/^\d*$/.test(unquoted) && !/^(?:\d*[<>]|&(?:>|$))/.test(unquoted)) {
                break;
            }
            i++;
            if (char === quote) {
                quote = "";
                continue;
            }
            if (!quote && (char === "'" || char === '"')) {
                quoted = true;
                quote = char;
                unquoted += "\0";
                continue;
            }
            if (char === "\\" && quote !== "'" && (!quote || isDoubleQuotedShellEscape(text[i]))) {
                if (i === text.length) {
                    problem = "Incomplete shell escape";
                    break;
                }
                escapedDelimiter = true;
                value += text[i++];
                if (!quote)
                    unquoted += "\0";
                continue;
            }
            if (quote !== "'" && (char === "$" || char === "`")) {
                const reference = char === "$" && VARIABLE_REFERENCE.exec(text.slice(i));
                if (reference)
                    references.push(reference[1]);
                expansions++;
                if (iteration) {
                    const binding = reference && iterationBinding(iteration, reference[1]);
                    const literal = /^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})/.exec(text.slice(i - 1));
                    if (char === "`" || text[i] === "(" || text[i] === "{" && !literal)
                        unproveIterations(iteration);
                    if (binding && literal)
                        iterationUse = { binding, at: value.length, length: literal[0].length, quoted: Boolean(quote) };
                }
                if (!unresolved)
                    fixedName = /^(-[\w-]+)=/.exec(value)?.[1];
                unresolved = true;
                if (!inConditional && shellExpansionSplits(text.slice(i), Boolean(quote)))
                    splits = true;
                if (char === "`" || text[i] === "(")
                    problem = "Shell command substitution";
            }
            if (quote !== "'" && char === "$" && /^\{[!#]?[A-Za-z_]\w*\[/.test(text.slice(i))) {
                arrayConstruct = "Shell array expansion";
                problem = arrayConstruct;
            }
            if (!inConditional && !quote && "*?[".includes(char)) {
                unresolved = true;
                splits = true;
            }
            if (!quote && char === "$" && text[i] === "'")
                opaque = "ANSI-C quoted shell word";
            if (!quote && char === "(") {
                if (unquoted.endsWith("<") || unquoted.endsWith(">"))
                    opaque = "Shell grouping or substitution (process substitution)";
                if (!inConditional && unquoted === "" && text[i] === "(")
                    opaque = "Shell arithmetic command";
                if (!inConditional && /^[A-Za-z_]\w*\+?=$/.test(unquoted))
                    arrayConstruct = "Shell array assignment";
            }
            if (!inConditional && !quote && /[()]/.test(char)) {
                problem ??= "Shell grouping or substitution";
                if (subshellDepth > 0 || (char === "(" && i === start + 1
                    && words.every(word => !word.quoted && /^(?:if|then|elif|else|do|\{|!)$/.test(word.value)))) {
                    edges.push(char);
                    inSubshell = true;
                    subshellDepth += char === "(" ? 1 : -1;
                }
            }
            value += char;
            if (!quote)
                unquoted += char;
        }
        if (quote)
            problem = "malformed shell arguments (unterminated quote)";
        const caseWord = readCases && !inConditional && readShellCaseWord(cases, value, !quoted && !unresolved && !escapedDelimiter, (value === "case" || value === "esac")
            && words.every(word => !word.quoted && /^(?:if|then|elif|else|do|\{|!)$/.test(word.value)));
        if (caseWord === "open" || caseWord === "close")
            finishCommand();
        if (caseWord && problem !== "Shell command substitution") {
            if (iterationUse)
                unprovedIterationHeaders.add(iterationUse.binding.header);
            continue;
        }
        const token = { value, startsQuoted, quoted, unresolved };
        if (opensConditional)
            conditional = { opener: token, regex: false };
        else if (closesConditional)
            conditional = undefined;
        else if (conditional)
            conditional.regex = unquoted === "=~";
        if (!inConditional)
            recordShellRedirection(token, text, start, i);
        recordReleaseShellWord(token, text.slice(start, i));
        const redirect = shellRedirection(token);
        const input = redirect?.joined ? redirect : previous && shellRedirection(previous);
        if (input && /^\d*<<-?$/.test(input.operator) && (redirect?.joined || !input.joined && !redirect)) {
            delimiters.push({ value: redirect ? value.slice(input.operator.length) : value,
                stripTabs: input.operator.endsWith("-"), expand: !quoted && !escapedDelimiter, opener: words, commandIndex: commands.length });
        }
        if (!inConditional)
            recordBraceExpansion(token, unquoted);
        if (arrayConstruct)
            shellArrays.set(token, arrayConstruct);
        if (opaque)
            unknownSyntax.set(token, opaque);
        if (edges.length)
            parenthesisEdges.set(token, edges);
        if (references.length)
            variableReferences.set(token, references);
        if (iterationUse) {
            const { binding, at, length, quoted } = iterationUse;
            if (expansions !== 1 || problem || hasBraceExpansion(token)
                || /[*?[]/.test(unquoted) || (!quoted && binding.values.some(value => /[\s*?[]/.test(value)))) {
                unprovedIterationHeaders.add(binding.header);
            }
            else {
                const prefix = value.slice(0, at), suffix = value.slice(at + length);
                iterationValues.set(token, binding.values.map(value => prefix + value + suffix));
            }
        }
        if (inheritedVariable(token, bindings))
            possibleGeneratorTargets.add(token);
        if (!inConditional && !startsQuoted && mentionsGenerator(token)) {
            const binding = /^([A-Za-z_][A-Za-z_0-9]*)=/.exec(value);
            if (binding)
                bindings.add(binding[1]);
        }
        if (splits)
            token.multipleWords = true;
        if (fixedName && !splits)
            optionNames.set(token, fixedName);
        if (problem)
            problems.set(token, problem);
        spans.set(token, { start, end: i });
        // Patterns and subjects are data, but substitutions inside them still run.
        if (caseWord)
            commands.push([token]);
        else
            words.push(token);
    }
    if (conditional)
        problems.set(conditional.opener, "malformed shell conditional (missing ]])");
    finishCommand();
    // A pipe to an interpreter can turn printed generator text into a command.
    // Keep the ordinary output-filter pipeline used by release workflows.
    let upstream = [];
    for (const command of commands) {
        if (upstream.length || piped.has(command))
            pipelineStages.add(command[0]);
        if (upstream.length) {
            const sink = releaseHookCommand(command)?.[0];
            const name = sink ? basename(sink.value) : "";
            pipelineProducers.set(command, upstream[0]);
            if (problems.get(command[0]) === BACKGROUND_OPERATOR) {
                problems.set(upstream[0][0], BACKGROUND_OPERATOR);
            }
            else if (sink?.unresolved || !/^(?:cat|awk|sed|grep|head|tail|cut|tr|sort|tee|uniq|wc)$/.test(name)
                || (name === "tee" && hookSyntaxProblem(command))) {
                for (const source of upstream)
                    problems.set(source[0], OPAQUE_PIPELINE);
            }
        }
        if (piped.has(command))
            upstream.push(command);
        else
            upstream = [];
    }
    if (offsets)
        for (const word of commands.flat()) {
            const span = spans.get(word);
            const start = offsets[span.start], end = offsets[span.end];
            if (shellRedirection(word)?.operator.endsWith("&") && end - start !== span.end - span.start)
                continuedDescriptors.add(word);
            spans.set(word, { start, end });
        }
    const ripgrepConfig = inheritedRipgrepConfig || commands.some(command => mentionsRipgrepConfig(command, configDepth, heredocBodies.get(command)));
    for (const command of commands) {
        originalArgCounts.set(command[0], command.length);
        if (ripgrepConfig)
            ripgrepConfigs.add(command[0]);
    }
    return { commands, spans, heredocBodies, ripgrepConfig };
}
/** Find compound redirects whose interaction with a pipeline or persistent exec needs a script. */
function groupedRedirectProblem(commands) {
    const groups = [];
    let previousPipe = false;
    for (const words of commands) {
        const pipe = followingReleaseOperator(words) === "pipe";
        const redirect = words.find(shellRedirection);
        const persistent = redirect && !isIsolatedReleaseCommand(words) && releaseShellExec(words) === "redirects" ? redirect : undefined;
        if (groups.length && redirect)
            groups.at(-1).redirect ??= redirect;
        for (const word of words) {
            const edges = parenthesisEdges.get(word) ?? (word.releaseKeyword || word === words[0] && isReleaseIterationHeader(words) ? [word.value] : []);
            for (const edge of edges) {
                const closes = edge === "(" ? ")" : compoundCloser.get(edge);
                if (closes)
                    groups.push({ closes, downstream: previousPipe, redirect });
                else if (groups.at(-1)?.closes === edge) {
                    const closed = groups.pop();
                    const target = closed.redirect ?? redirect;
                    if (!target)
                        continue;
                    if (pipe || closed.downstream)
                        return { kind: "groupedPipelineRedirect", construct: "redirect in a grouped pipeline stage", words, target };
                    if (redirect && closed.persistent) {
                        return { kind: "redirect", construct: "persistent exec inside a redirected group", words, target: redirect };
                    }
                    const enclosing = groups.at(-1);
                    if (enclosing) {
                        enclosing.redirect ??= target;
                        enclosing.persistent ??= closed.persistent;
                    }
                }
            }
        }
        if (persistent && groups.length)
            groups.at(-1).persistent ??= persistent;
        previousPipe = pipe;
    }
}
/** Collect the exact literal evaluator payload instead of treating its argv as independent shell strings. */
function literalEvaluator(words, enclosingShell) {
    const command = unwrapShellBuiltin(words);
    if (!command)
        return undefined;
    const [program, ...args] = command;
    const name = basename(program.value);
    if (name === "eval") {
        const body = args[0]?.value === "--" ? args.slice(1) : args;
        return {
            anchor: body[0] ?? program,
            shell: enclosingShell ?? "an unverified caller",
            inline: releaseShellBuiltin(words)?.[0].value === "eval",
            body: body.some(word => word.unresolved || hasBraceExpansion(word)) || body[0]?.value.startsWith("-")
                ? undefined : body.map(word => word.value).join(" "),
        };
    }
    if (!isShellEvaluator(name))
        return undefined;
    let unsupported;
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag.unresolved)
            return { anchor: flag };
        if (!/^[+-][^-]/.test(flag.value) && !flag.value.startsWith("--"))
            break;
        if (flag.value === "--")
            break;
        if (flag.value === "--rcfile" || flag.value === "--init-file")
            return { anchor: flag, mode: flag.value };
        const short = /^-([A-Za-z]+)$/.exec(flag.value)?.[1];
        if (short?.includes("c")) {
            const mode = short.replace("c", "");
            const modeProblem = mode && unsupportedReleaseShellMode([{ value: "set" }, { value: "-" + mode }], name);
            const body = args[index + 1];
            return {
                anchor: body ?? flag,
                shell: name,
                body: !unsupported && !modeProblem && !flag.unresolved && body && !body.unresolved ? body.value : undefined,
                mode: unsupported || modeProblem || undefined,
            };
        }
        if (flag.value.startsWith("--"))
            unsupported ??= unsupportedEvaluatorLaunchOption(flag.value, name);
        else {
            const setArgs = [{ value: "set" }, flag];
            if (/^[+-][eu]*[oO]$/.test(flag.value) && args[index + 1])
                setArgs.push(args[++index]);
            unsupported ??= unsupportedReleaseShellMode(setArgs, name);
        }
    }
}
/** Use the same recursion limit for grammar validation and executable-body inspection. */
const MAX_EVALUATOR_DEPTH = 8;
/** Locate executable source and argv for the additive check, independently of legacy mode refusals. */
export function releaseEvaluatorLaunch(words) {
    const command = unwrapShellBuiltin(words);
    if (!command)
        return undefined;
    const [program, ...args] = command;
    const name = basename(program.value);
    if (program.unresolved || !isShellEvaluator(name))
        return undefined;
    if (name === "eval") {
        // Eval concatenates words into shell source. A quoted command stays one
        // token here, but any standalone flag word can become executable argv.
        const argv = args[0]?.value === "--" ? args.slice(1) : args;
        return {
            program, argv,
            source: argv.some(word => word.unresolved || hasBraceExpansion(word))
                ? undefined : { body: argv.map(word => word.value).join(" "), words: argv },
        };
    }
    let commandMode = false;
    let index = 0;
    for (; index < args.length; index++) {
        const option = args[index];
        if (option.unresolved)
            break;
        const { value } = option;
        if (value === "--") {
            index++;
            break;
        }
        if (!/^(?:[+-][^-]|--.)/.test(value))
            break;
        const short = /^-([A-Za-z]+)$/.exec(value)?.[1];
        if (short?.includes("c"))
            commandMode = true;
        if (/^[+-][A-Za-z]*[oO]$/.test(value) || value === "--rcfile" || value === "--init-file")
            index++;
    }
    if (!commandMode)
        return undefined;
    const body = args[index];
    // After -c's source string even -- is a positional word ($0), not
    // an argv terminator. Refuse flag words without trying to prove whether
    // this body reads, expands, or shifts those parameters.
    return {
        program, argv: [...args.slice(0, index), ...args.slice(index + 1)],
        source: body && !body.unresolved && !hasBraceExpansion(body) ? { body: body.value, words: [body] } : undefined,
    };
}
/** Walk executable commands in literal evaluator bodies without interpreting quoted data elsewhere. */
export function* literalEvaluatorCommands(words, depth = 0) {
    const source = releaseEvaluatorLaunch(words)?.source;
    if (!source || depth >= MAX_EVALUATOR_DEPTH)
        return;
    for (const command of parseReleaseHook(source.body, "workflow", releaseHookUsesRipgrepConfig(words), depth + 1, iterationScopes.get(words[0])).commands) {
        yield command;
        yield* literalEvaluatorCommands(command, depth + 1);
    }
}
/** True for lexical faults that cannot be treated as an ordinary command or opaque file. */
function unclassifiedSyntax(problem, recursive) {
    return problem !== undefined && (/^(?:malformed shell|Incomplete shell|Shell background)/.test(problem)
        || recursive && (problem === OPAQUE_PIPELINE || /^(?:Shell command substitution|Shell grouping or substitution|Here-document with a possible generator)/.test(problem)));
}
/** The one decision point for the supported release-shell subset. */
export function inspectReleaseHookSubset(parsed, source, hook, audit, relevant = () => true, forward, depth = 0, evaluatorShell, sharesHookShell = true) {
    const { commands, spans } = parsed;
    const scope = audit === "publish" ? "workflow" : audit === "manifest" ? "hook" : audit;
    const effective = (words) => words === forward?.recipient ? [...words, ...forward.args] : words;
    const participates = (words) => relevant(effective(words));
    // Forwarded argv retains the caller token, but a refusal in the callee points to its command.
    const refuse = (kind, construct, words, token = words[0]) => {
        const refusal = new ReleaseShellSubsetError(kind, construct, hook, (spans.get(token) ?? spans.get(words[0])).start);
        return { words, problem: refusal.message, refusal };
    };
    // The generic manifest audit does not impose release-entry-only policy on adjacent scripts.
    const existing = audit !== "manifest" && releaseHookConstructProblem(commands, source, spans, hook, scope, participates);
    if (existing)
        return refuse(existing.kind, existing.construct, existing.words);
    if (!commands.some(participates))
        return undefined;
    const grouped = groupedRedirectProblem(commands);
    if (grouped)
        return refuse(grouped.kind, grouped.construct, grouped.words, grouped.target);
    for (const words of commands) {
        for (const token of words) {
            if (hasBraceExpansion(token))
                return refuse("braceExpansion", "unquoted brace expansion in shell options or operands", words, token);
            const array = shellArrays.get(token);
            if (array && audit !== "publish")
                return refuse("arrayExpansion", array.toLowerCase(), words, token);
            const opaque = unknownSyntax.get(token);
            if (opaque && audit !== "publish")
                return refuse("opaque", opaque, words, token);
            const syntax = problems.get(token);
            if (unclassifiedSyntax(syntax, depth > 0 && !array))
                return refuse("opaque", syntax, words, token);
        }
        const command = effective(words);
        if (depth > 0 && sharesHookShell && !isIsolatedReleaseCommand(words)) {
            const exec = releaseShellExec(command);
            if (exec === "replace")
                return refuse("control", "exec replaces the shell", words);
            if (exec === "redirects" && command.some(shellRedirection))
                return refuse("redirect", "persistent exec redirection", words);
        }
        const mode = unsupportedShellSemantics(command, evaluatorShell);
        if (mode)
            return refuse("shellMode", mode, words, unwrapShellBuiltin(command)?.[0]);
        const evaluator = literalEvaluator(command, evaluatorShell);
        if (!evaluator)
            continue;
        if (evaluator.mode)
            return refuse("shellMode", "shell evaluator mode " + evaluator.mode, words, evaluator.anchor);
        const body = evaluator.body;
        if (body === undefined || depth >= MAX_EVALUATOR_DEPTH)
            return refuse("evaluator", "unclassified shell evaluator body", words, evaluator.anchor);
        const nested = inspectReleaseHookSubset(parseReleaseHook(body, scope), body, hook, audit, undefined, undefined, depth + 1, evaluator.shell, sharesHookShell && evaluator.inline === true && !isIsolatedReleaseCommand(words));
        if (nested)
            return refuse(nested.refusal.kind, nested.refusal.construct + " in shell evaluator body at offset " + nested.refusal.offset, words, evaluator.anchor);
    }
    return undefined;
}
/** Commands on the unconditional path through the list, excluding branches and loop bodies. */
export function unconditionalReleaseCommands(commands) {
    const guaranteed = new Set();
    const compounds = [];
    const shell = { mayStop: false };
    let afterConditional = false;
    let previousPipe = false;
    for (const words of commands) {
        const following = followingReleaseOperator(words);
        let incomingPipe = previousPipe;
        for (const word of words) {
            if (!word.releaseKeyword && !(word === words[0] && isReleaseIterationHeader(words)))
                break;
            const closes = compoundCloser.get(word.value);
            const enclosing = compounds.at(-1);
            if (closes) {
                compounds.push({ opens: word.value, closes, incomingPipe, mayStop: (enclosing ?? shell).mayStop,
                    conditional: afterConditional || enclosing?.conditional === true || (word.value !== "{" && word.value !== "if") });
                incomingPipe = false;
            }
            else if (enclosing?.closes === word.value) {
                compounds.pop();
                if (enclosing.mayStop && !enclosing.incomingPipe && following !== "pipe")
                    (compounds.at(-1) ?? shell).mayStop = true;
            }
            else if (word.value === "then" && enclosing?.opens === "if")
                enclosing.conditional = true;
        }
        const enclosing = compounds.at(-1);
        const scope = enclosing ?? shell;
        if (!scope.mayStop && !afterConditional && enclosing?.conditional !== true)
            guaranteed.add(words);
        // A terminator in a separate pipeline process cannot stop this list.
        // In a compound stage it can still stop later commands within that stage.
        if (!incomingPipe && following !== "pipe" && !subshellCommands.has(words[0]) && releaseShellTerminator(words))
            scope.mayStop = true;
        afterConditional = following === "pipe" ? afterConditional : following !== undefined;
        previousPipe = following === "pipe";
    }
    return guaranteed;
}
//# sourceMappingURL=release-hook-grammar.js.map