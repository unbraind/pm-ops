/**
 * Tests for the shared shell-text scanner and the main-invocation guard.
 *
 * These live beside the modules rather than inside a gate's suite because both
 * release gates depend on them while not every package carries both gates.
 * When these assertions belonged to the changelog-date suite, propagating the
 * scanner to a package without that gate silently dropped a branch from
 * coverage -- which is the failure this file exists to prevent.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { bashArrayDeclarations, bashArrays, commandArguments, commandName, dedentRunBlocks, expandArrays, heredocBodyLines, joinContinuations, npmShellWordMaySplit, packageScriptCommand, redirectsShellStdin, redirectsShellStdout, releaseHookCommand, shellRedirection, tokenizeCommands } from "../shell-scan.ts";
import * as publishedShellScan from "pm-ops/shell-scan";
import { auditPublishAttestation, publishInvocationsIn } from "../attestation.ts";
import { isShellAssignment } from "../release-shell-constructs.ts";
import { parseReleaseHook } from "../release-hook-grammar.ts";
import { isMainInvocation } from "../scripts/main-invocation.ts";

test("quoted YAML command values are recursively tokenized", () => {
  const commands = tokenizeCommands('run: "npm publish --access public"');
  assert.ok(commands.some((command) => command.map((token) => token.value).join(" ") === "npm publish --access public"));
});

test("#391 the published shell scanner retains both descriptor visibility helpers", () => {
  const scan = (source: string) => tokenizeCommands(source)[0];
  assert.equal(redirectsShellStdout(scan("head 3>&1 >preview 1>&3")), false);
  assert.equal(redirectsShellStdout(scan("head >preview")), true);
  assert.equal(redirectsShellStdin(scan("head <preview")), true);
  assert.equal(redirectsShellStdin(scan("head 0<&0")), false);
  const [publishedIn] = publishedShellScan.tokenizeCommands("head <preview");
  assert.equal(publishedShellScan.redirectsShellStdin(publishedIn), true);
  const [publishedOut] = publishedShellScan.tokenizeCommands("head >preview");
  assert.equal(publishedShellScan.redirectsShellStdout(publishedOut), true);
});

test("the command prefix ends after each timeout's duration", () => {
  const [tokens] = tokenizeCommands('timeout -k 2s 60 timeout --foreground "$LIMIT" npm --version');
  assert.equal(commandName(tokens!), "npm");
  assert.deepEqual(commandArguments(tokens!).map(({ value }) => value), ["--version"]);
});

test("exec options use decoded argv while shell assignments still require an unquoted name", () => {
  for (const option of ["-a", '"-a"', "'-a'"]) {
    const [command] = tokenizeCommands(`exec ${option} release-hook npm run writer`);
    assert.equal(commandName(command), "npm");
    assert.deepEqual(packageScriptCommand(command)?.map(word => word.value), ["npm", "run", "writer"]);
  }
  for (const prefix of ["TITLE=release", '"TITLE=release"']) {
    const [command] = tokenizeCommands(`${prefix} npm run writer`);
    assert.equal(commandName(command), prefix.startsWith('"') ? "TITLE=release" : "npm");
  }
});

test("#353 quoted npm option values keep glob characters literal", () => {
  const closed = tokenizeCommands("npm --logs-dir 'quoted*' ci");
  const unterminated = tokenizeCommands("npm --logs-dir 'quoted*");
  assert.equal(npmShellWordMaySplit(closed[0]![2]!), false);
  assert.equal(npmShellWordMaySplit(unterminated[0]![2]!), false);
  assert.equal(unterminated[1]?.[0]?.unresolved, true);
  const escapedQuote = tokenizeCommands(String.raw`npm --logs-dir "a\"*" ci`);
  assert.equal(escapedQuote[0]?.[2]?.value, 'a"*');
  assert.equal(npmShellWordMaySplit(escapedQuote[0]![2]!), false);
});

test("joined numeric redirection targets preserve the next option", () => {
  for (const redirect of ["2>1", "2>>1", "2>&1", "2> 1", "<> input", "<<- EOF"]) {
    const [tokens] = tokenizeCommands(`npm publish ${redirect} --provenance`);
    assert.deepEqual(commandArguments(tokens!).map(({ value }) => value), ["publish", "--provenance"], redirect);
  }
});

test("continued descriptor duplication preserves the remaining argv", () => {
  const continuation = "\\" + "\n";
  for (const redirect of ["2>" + continuation + "&1", "2" + continuation + ">&1", "2>&" + continuation + "1"]) {
    const commands = tokenizeCommands("printf " + redirect + " example | cat");
    assert.deepEqual(commands.map(commandName), ["printf", "cat"]);
    assert.deepEqual(commandArguments(commands[0]).map(word => word.value), ["example"], redirect);
  }
  for (const literal of ['2">"', "2\\>"]) {
    const commands = tokenizeCommands("printf " + literal + continuation + "& cat");
    assert.deepEqual(commands.map(commandName), ["printf", "cat"]);
    assert.deepEqual(commandArguments(commands[0]).map(word => word.value), ["2>"], literal);
  }
});

test("attached combined output redirections end the word and standalone ampersands end the command", () => {
  const literal = tokenizeCommands("printf 'hi&>out'&echo done");
  assert.deepEqual(literal.map(commandName), ["printf", "echo"]);
  assert.deepEqual(commandArguments(literal[0]).map(word => word.value), ["hi&>out"]);
  for (const operator of ["&>", "&>>"]) {
    for (const space of [" ", ""]) {
      const commands = tokenizeCommands("printf hi" + space + operator + "'release log'&echo done");
      assert.deepEqual(commands.map(commandName), ["printf", "echo"]);
      assert.deepEqual(commandArguments(commands[0]).map(word => word.value), ["hi"]);
      assert.equal(commands[0][2].value, operator + "release log");
      assert.deepEqual(shellRedirection(commands[0][2]), { operator, joined: true });
    }
  }
});

test("an unknown array reference is left in place rather than erased", () => {
  // Erasing it would turn "this scan does not understand the command" into
  // "this command carries no flags", which reads as a pass.
  assert.equal(expandArrays('cmd "${missing[@]}"', new Map()), 'cmd "${missing[@]}"');
  assert.equal(expandArrays('cmd "${known[@]}"', new Map([["known", "--a --b"]])), "cmd --a --b");
});

test("bashArrays collapses whitespace so a multi-line declaration is one flag string", () => {
  assert.equal(bashArrays("common=(\n  --a\n  --b\n)").get("common"), "--a --b");
});

test("array declarations retain exact UTF-16 extents and empty operands", () => {
  assert.deepEqual(bashArrayDeclarations(""), []);
  assert.deepEqual(bashArrayDeclarations("A=()"), [{ name: "A", value: "", start: 0, end: 4 }]);
  assert.deepEqual(bashArrayDeclarations("  _x2=( a )tail"), [{ name: "_x2", value: "a", start: 2, end: 11 }]);
  assert.deepEqual(bashArrayDeclarations("😀 A=(x)\nB=(y)"), [
    { name: "A", value: "x", start: 3, end: 8 },
    { name: "B", value: "y", start: 9, end: 14 },
  ]);
});

test("array candidates require ECMAScript whitespace and immediate assignment syntax", () => {
  for (const text of [";A=(x)", "éA=(x)", "9A=(x)", "A =()", "A= ()", "A+=()", "A[0]=()", "A", "A="]) {
    assert.deepEqual(bashArrayDeclarations(text), [], text);
  }
  assert.deepEqual([...bashArrays("# A=(x)\u00a0B=(y)\u2028C=(z)\ufeffD=()")], [
    ["A", "x"], ["B", "y"], ["C", "z"], ["D", ""],
  ]);
});

test("array operands preserve quotes, escapes and broad literal source", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["A=( \n\t )", ""],
    ["A=('' \"\")", "'' \"\""],
    ["A=('a(b)\\c'\"d(e)\"tail)", "'a(b)\\c'\"d(e)\"tail"],
    ["A=(\\(x\\) \\\" \\' \\\\)", "\\(x\\) \\\" \\' \\\\"],
    ['A=("a\\"b\\)c")', '"a\\"b\\)c"'],
    ["A=('a\n  b' \"c\t\td\" e\\\nf)", "'a b' \"c d\" e\\ f"],
    ['A=($VAR `literal` # ; & | "$(literal)" \'"\')', '$VAR `literal` # ; & | "$(literal)" \'"\''],
  ];
  for (const [text, value] of cases) assert.deepEqual([...bashArrays(text)], [["A", value]], text);
});

test("malformed array candidates recover later valid starts without whole-shell filtering", () => {
  for (const text of ["A=(", "A=(x", "A=('x)", 'A=("x)', "A=(x\\", 'A=("x\\']) {
    assert.deepEqual(bashArrayDeclarations(text), [], text);
  }
  assert.deepEqual([...bashArrays("A=( bare ( B=(ok) C=())")], [["B", "ok"], ["C", ""]]);
  assert.deepEqual([...bashArrays("A=('broken\n B=(ok)")], [["B", "ok"]]);
  assert.deepEqual([...bashArrays('A=("broken\n B=(ok)')], [["B", "ok"]]);
  assert.deepEqual([...bashArrays("A=($(echo x)) B=(ok)")], [["B", "ok"]]);
  assert.deepEqual([...bashArrays("echo ' A=(ok) '")], [["A", "ok"]]);
  assert.deepEqual([...bashArrays("A=(x\n y)) B=(ok)")], [["A", "x y"], ["B", "ok"]]);
});

test("successful arrays consume their extent and keep duplicate declaration order", () => {
  const text = 'A=(" B=(inner)") Z=(first) A=(last) Z=(broken';
  assert.deepEqual(bashArrayDeclarations(text).map(({ name, value }) => ({ name, value })), [
    { name: "A", value: '" B=(inner)"' }, { name: "Z", value: "first" }, { name: "A", value: "last" },
  ]);
  assert.deepEqual([...bashArrays(text)], [["A", "last"], ["Z", "first"]]);
  assert.deepEqual(bashArrayDeclarations(text), bashArrayDeclarations(text));
  assert.deepEqual(bashArrayDeclarations("A=()B=() C=()"), [
    { name: "A", value: "", start: 0, end: 4 }, { name: "C", value: "", start: 9, end: 13 },
  ]);
});

test("empty known arrays expand while quoted, escaped and unknown references stay literal", () => {
  const arrays = bashArrays("A=()");
  assert.equal(expandArrays('cmd "${A[@]}" ${A[@]}', arrays), "cmd  ");
  assert.equal(expandArrays("cmd '${A[@]}' \\${A[@]} ${missing[@]} ${A[*]}", arrays), "cmd '${A[@]}' \\${A[@]} ${missing[@]} ${A[*]}");
});

test("attestation binds empty and duplicate arrays in source order", () => {
  const source = { file: "release.sh", text: [
    "FLAGS=(--provenance)", 'npm publish "${FLAGS[@]}"', "FLAGS=()", 'npm publish "${FLAGS[@]}"',
    "FLAGS=('unused)' --provenance)", 'npm publish "${FLAGS[@]}"',
  ].join("\n") };
  assert.deepEqual(publishInvocationsIn(source).map(({ command }) => command.map(({ value }) => value)), [
    ["npm", "publish", "--provenance"], ["npm", "publish"], ["npm", "publish", "unused)", "--provenance"],
  ]);
  const result = auditPublishAttestation([source]);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0]!, /npm publish/);
});

test("the main-invocation guard answers both ways", () => {
  // Name the module under test, not a gate: not every package carries the same
  // gates, and a path that resolves nowhere makes realpathSync throw rather
  // than answer.
  const self = fileURLToPath(import.meta.resolve("../scripts/main-invocation.ts"));
  const url = import.meta.resolve("../scripts/main-invocation.ts");
  assert.equal(isMainInvocation(["node", self], url), true);
  assert.equal(isMainInvocation(["node", fileURLToPath(import.meta.url)], url), false);
  assert.equal(isMainInvocation(["node"], url), false);
});
test("a backslash continuation makes one logical command out of several lines", () => {
  assert.equal(
    joinContinuations("npm publish \\\n  --provenance \\\n  --access public\n"),
    "npm publish   --provenance   --access public\n",
  );
  // A backslash that does not end a line is an ordinary character.
  assert.equal(joinContinuations("printf 'a\\tb'\n"), "printf 'a\\tb'\n");
});

test("an array reference is replaced by the declaration's contents, quoted or bare", () => {
  const arrays = bashArrays('common=( --access public --provenance )\n');
  assert.equal(expandArrays('npm publish "${common[@]}"', arrays), "npm publish --access public --provenance");
  assert.equal(expandArrays("npm publish ${common[@]}", arrays), "npm publish --access public --provenance");
});

test("run-block content is dedented the way YAML delivers it to bash", () => {
  // The block's indentation is learned from its first non-blank line, a line
  // keeps any indentation beyond the block's own, and the block ends at the
  // first non-blank line indented less -- which is where YAML ends it too.
  assert.equal(
    dedentRunBlocks(["      - run: |", "          cat <<EOF", "            deeper prose", "          EOF", "          NPM=npm", "      - name: next"].join("\n")),
    ["      - run: |", "cat <<EOF", "  deeper prose", "EOF", "NPM=npm", "      - name: next"].join("\n"),
  );
  // A folded block (`>`) is dedented the same way, and blank lines stay
  // blank because YAML keeps them as empty content.
  assert.equal(
    dedentRunBlocks(["  run: >-", "", "    deep", "      deeper"].join("\n")),
    ["  run: >-", "", "deep", "  deeper"].join("\n"),
  );
  // A comment after the indicator is still a header, and a CRLF line ending
  // survives the strip.
  assert.equal(
    dedentRunBlocks("  run: | # note\r\n    x\r\n"),
    "  run: | # note\r\nx\r\n",
  );
  // A `run:`-shaped line inside another block's content is content, not a
  // header: the scan consumes each block before looking for the next.
  assert.equal(
    dedentRunBlocks(["  run: |", "    cat <<X", "    run: |", "      payload", "    X"].join("\n")),
    ["  run: |", "cat <<X", "run: |", "  payload", "X"].join("\n"),
  );
});

test("run-block dedenting refuses shapes YAML would not deliver as blocks", () => {
  // A header whose next non-blank line is indented no deeper holds an empty
  // block, so the following line is not content and is left untouched.
  assert.equal(
    dedentRunBlocks(["  run: |", "next: value"].join("\n")),
    ["  run: |", "next: value"].join("\n"),
  );
  // A header at the end of the file, or followed only by blank lines, holds
  // no content at all.
  assert.equal(dedentRunBlocks("prior\n  run: |"), "prior\n  run: |");
  assert.equal(dedentRunBlocks("  run: |\n\n"), "  run: |\n\n");
  // A `run:` value that is not a block scalar is not a header. A block scalar
  // under any other key IS consumed, and its body is replaced by blank lines:
  // it is data no shell runs, and leaving it in the text lets a publish written
  // inside it be discovered as a real invocation. The line count is preserved
  // so every line-indexed scan downstream still lines up.
  assert.equal(
    dedentRunBlocks(["  run: npm publish", "  env: |", "    FOO=1"].join("\n")),
    ["  run: npm publish", "  env: |", ""].join("\n"),
  );
});

test("an explicit block indentation indicator (|2) is accepted and dedented", () => {
  // YAML allows `run: |2` to declare the content indentation explicitly. The
  // header must be recognised so the block is dedented; otherwise the YAML
  // indentation stays and a heredoc terminator at the start of the shell line
  // never matches, swallowing every later assignment as heredoc payload.
  assert.equal(
    dedentRunBlocks(["  run: |2", "    cat <<EOF", "      deeper prose", "    EOF", "    NPM=npm"].join("\n")),
    ["  run: |2", "cat <<EOF", "  deeper prose", "EOF", "NPM=npm"].join("\n"),
  );
  // The chomping indicator may appear before or after the indentation digit.
  assert.equal(
    dedentRunBlocks(["  run: |-2", "    cat <<EOF", "    EOF", "    NPM=npm"].join("\n")),
    ["  run: |-2", "cat <<EOF", "EOF", "NPM=npm"].join("\n"),
  );
  assert.equal(
    dedentRunBlocks(["  run: |2-", "    cat <<EOF", "    EOF", "    NPM=npm"].join("\n")),
    ["  run: |2-", "cat <<EOF", "EOF", "NPM=npm"].join("\n"),
  );
  // A folded block with an explicit indicator is dedented the same way.
  assert.equal(
    dedentRunBlocks(["  run: >2", "    echo hi"].join("\n")),
    ["  run: >2", "echo hi"].join("\n"),
  );
});

test("a dedented |2 heredoc terminator lets unset FLAG invalidate the publish (fail-open guard)", () => {
  // Without dedent the heredoc terminator `EOF` sits at the YAML indentation
  // level, not at the shell line start, so it never matches. The heredoc
  // swallows the rest of the block: `unset FLAG` is heredoc body (not processed
  // by the scope tracker), FLAG stays visible, and `$FLAG` expands to
  // `--provenance` — so `npm publish $FLAG` reads as attested and the gate
  // passes clean over an unattested publish. With dedent the terminator
  // matches, `unset FLAG` is real shell source, FLAG is removed, and `$FLAG`
  // is unresolved — the publish is correctly refused.
  const workflow = [
    "name: release",
    "on: push",
    "jobs:",
    "  release:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    // Content sits at column 10, not 8. The indentation indicator counts from
    // the PARENT node, and in a sequence entry the `- ` marker is part of that
    // node's indentation - so `|2` under `      - run:` means column 8 + 2.
    // The earlier fixture put the content at column 8, which a real YAML parser
    // rejects outright, so this guard was asserting against a document GitHub
    // Actions could never have run.
    "      - run: |2",
    "          FLAG=--provenance",
    "          cat <<EOF",
    "            heredoc payload",
    "          EOF",
    "          unset FLAG",
    "          npm publish $FLAG",
  ].join("\n");
  const result = auditPublishAttestation([{ file: ".github/workflows/release.yml", text: workflow }]);
  assert.equal(result.failures.length, 1,
    "the unattested publish after unset FLAG must be refused");
  assert.deepEqual(result.recognition, { kind: "recognized", count: 1 });
});

test("dedenting does not refuse a publish that carries --provenance on every path (fail-closed guard)", () => {
  // Every publish in this workflow carries `--provenance` — one through an
  // indexed scalar that survives the heredoc, one directly. Dedenting must not
  // break the scan so badly that it loses the flag or invents a missing
  // publish — a fail-closed regression would refuse a release that IS attested.
  const workflow = [
    "name: release",
    "on: push",
    "jobs:",
    "  release:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: |2",
    "          FLAG=--provenance",
    "          cat <<EOF",
    "            heredoc payload",
    "          EOF",
    "          npm publish $FLAG",
    "      - run: |",
    "          npm publish --provenance",
  ].join("\n");
  const result = auditPublishAttestation([{ file: ".github/workflows/release.yml", text: workflow }]);
  assert.equal(result.failures.length, 0,
    "an attested workflow must not be refused after dedent");
  assert.deepEqual(result.recognition, { kind: "recognized", count: 2 });
});
test("a sequence entry's marker counts toward the indentation an indicator measures from", () => {
  // Verified against a real YAML parser rather than argued from the spec: with
  // the content at column 12, `      - run: |4` parses and yields fully
  // dedented content, while putting it at column 10 does not parse at all. So
  // the indicator counts from the parent node, and in a sequence entry the
  // `- ` marker is part of that node's indentation.
  //
  // Stripping two columns too few leaves residual indentation, which is enough
  // to stop a heredoc terminator matching at the shell line start - and an
  // unterminated heredoc swallows every assignment and publish after it.
  assert.equal(
    dedentRunBlocks([
      "      - run: |4",
      "            cat <<EOF",
      "            EOF",
      "            NPM=npm",
    ].join("\n")),
    ["      - run: |4", "cat <<EOF", "EOF", "NPM=npm"].join("\n"),
  );

  // A nested sequence entry adds its marker too.
  assert.equal(
    dedentRunBlocks(["  - - run: |2", "        echo hi"].join("\n")),
    ["  - - run: |2", "echo hi"].join("\n"),
  );
});


test("the exported YAML dedenter preserves quoted-key decoding independently of the auditor", () => {
  for (const key of ["run", "'run'", "\"run\"", "\"r\\u0075n\"", "\"r\\U00000075n\"", "\"ru\\x6e\""]) {
    assert.equal(dedentRunBlocks(`  ${key}: |\n    npm publish --provenance`), `  ${key}: |\nnpm publish --provenance`, key);
  }
  for (const key of ["\"ru\\nn\"", "\"no\\qte\"", "\"r\\UFFFFFFFFn\"", "\"r\\uD800n\"", "'NOTE''S'", "\"NO\\\"TE\""]) {
    assert.equal(dedentRunBlocks(`  ${key}: |\n    npm publish --provenance`), `  ${key}: |\n`, key);
  }
});

test("quoted and escaped redirection characters stay in argv", () => {
  for (const literal of ['2">"', "2'>'", String.raw`2\>`]) {
    const [command] = tokenizeCommands(`pm-changelog --title ${literal} --check 2>"release log"`);
    assert.deepEqual(commandArguments(command).map(word => word.value), ["--title", "2>", "--check"], literal);
  }
});

test("a clobber redirection keeps its target out of argv without consuming a later pipe", () => {
  for (const redirect of ['2>|"release log"', '>| "release log"']) {
    const commands = tokenizeCommands(`pm-changelog ${redirect} --check | cat`);
    assert.deepEqual(commands.map(commandName), ["pm-changelog", "cat"]);
    assert.deepEqual(commandArguments(commands[0]).map(word => word.value), ["--check"], redirect);
  }
});


test("unquoted file redirects split attached arguments while retaining descriptor and data words", () => {
  for (const [source, args, redirects] of [
    ["printf hello>preview.log", ["hello"], [{ operator: ">", joined: true }]],
    ["printf hello>> preview.log", ["hello"], [{ operator: ">>", joined: false }]],
    ["printf hello2>preview.log", ["hello2"], [{ operator: ">", joined: true }]],
    ["printf hello 2>preview.log", ["hello"], [{ operator: "2>", joined: true }]],
    ["printf hello<input", ["hello"], [{ operator: "<", joined: true }]],
    ["printf hello <input>output", ["hello"], [{ operator: "<", joined: true }, { operator: ">", joined: true }]],
    ["printf hello < input>output", ["hello"], [{ operator: "<", joined: false }, { operator: ">", joined: true }]],
    ["printf hello>first>output", ["hello"], [{ operator: ">", joined: true }, { operator: ">", joined: true }]],
    ['printf "2">preview.log', ["2"], [{ operator: ">", joined: true }]],
    [String.raw`printf \2>preview.log`, ["2"], [{ operator: ">", joined: true }]],
    ["printf 'hello>preview.log'", ["hello>preview.log"], []],
    [String.raw`printf hello\>preview.log`, ["hello>preview.log"], []],
  ] as const) {
    const [command] = tokenizeCommands(source);
    assert.deepEqual(commandArguments(command).map(word => word.value), args, source);
    assert.deepEqual(command.map(shellRedirection).filter(Boolean), redirects, source);
  }
});

test("Round HA continuations remove exactly the executable newline", () => {
  const input = "printf '%s' first\\ \\\nsecond\nprintf '%s' first\\\n  second";
  const logical = "printf '%s' first\\ second\nprintf '%s' first  second";
  assert.equal(joinContinuations(input), logical);
  assert.deepEqual(tokenizeCommands(joinContinuations(input)).map(tokens => tokens.slice(2).map(word => word.value)),
    [["first second"], ["first", "second"]]);
});

test("Round HA a comment after a separator cannot open a heredoc", () => {
  for (const separator of [";", "&&", "||", "|", "&", ")"]) {
    const example = "echo ready" + separator + "# << EOF\nnpm publish --provenance";
    assert.deepEqual(heredocBodyLines(example.split("\n")), [false, false], separator);
  }
  assert.deepEqual(heredocBodyLines(["((1))# << EOF", "npm publish"]), [false, false]);
  for (const word of ["name#suffix", "name\\ #suffix", "'#'", "\\#", '"name;"#', "$((1))#suffix"]) {
    const example = "echo " + word + " <<'EOF'\nnpm publish\nEOF";
    assert.deepEqual(heredocBodyLines(example.split("\n")), [false, true, true], word);
  }
});

test("Round HC shell assignment names are parsed before quote removal", () => {
  assert.equal(isShellAssignment({ value: "FOO=bar" }), true);
  assert.equal(isShellAssignment({ value: "FOO=bar", startsQuoted: true }), false);
  for (const name of ['FO"O"', 'F\\OO', "F''OO"]) {
    const [words] = tokenizeCommands(name + '=bar pm-changelog');
    assert.equal(commandName(words), 'FOO=bar');
    assert.equal(packageScriptCommand(words)?.[0]?.value, 'FOO=bar');
    assert.equal(releaseHookCommand(parseReleaseHook(name + '=bar pm-changelog').commands[0])?.[0]?.value, 'FOO=bar');
  }
  for (const command of ['FOO="bar" pm-changelog', "env 'FOO=bar' pm-changelog", 'F\\\nOO=bar pm-changelog']) {
    assert.equal(commandName(tokenizeCommands(command)[0]), 'pm-changelog');
    assert.equal(releaseHookCommand(parseReleaseHook(command).commands[0])?.[0]?.value, 'pm-changelog');
  }
});

test("Round HC continuations preserve local substitution quotes and rejoin executable words", () => {
  const literal = "value=\\\ncontinued";
  const command = 'printf "%s" "$(printf \'%s\' \'' + literal + '\')"';
  assert.equal(joinContinuations("echo ready\\\n"), "echo ready");
  assert.deepEqual(tokenizeCommands(command.replace("$(", "$\\\n(")), tokenizeCommands(command));
  assert.equal(joinContinuations(command.replace("$(", "$\\\n(")), command);
  assert.equal(joinContinuations(command.replace("$(", "$\\\n\\\n(")), command);
  assert.equal(joinContinuations(command), command);
  assert.equal(joinContinuations('printf "%s" "' + literal + '"'), 'printf "%s" "value=continued"');
  assert.equal(joinContinuations(command + '\nprintf "%s" "' + literal + '"'), command + '\nprintf "%s" "value=continued"');
  const nested = `printf "%s" "$( (printf '%s' '${literal}') )"`;
  const legacy = "echo `echo 'a\\\nb'`";
  assert.deepEqual(tokenizeCommands(legacy).at(-1)?.map(word => word.value), ["echo", "ab"]);
  assert.equal(joinContinuations(nested), nested);
});

test("Round HC double-quoted here-document delimiters preserve literal backslashes", () => {
  assert.deepEqual(heredocBodyLines(['cat <<"EO' + "\\"]), [false]);
  assert.match(joinContinuations('cat <<"EO\\\nF"\nEOF\nprintf ready'), /^cat <<"EOF"/);
  for (const [delimiter, terminator] of [['EO\\F', 'EO\\F'], ['EO\\"F', 'EO"F']]) {
    const body = 'cat <<"' + delimiter + '"\nordinary \\\ndata\n' + terminator + '\nnpm pub\\\nlish';
    assert.equal(joinContinuations(body), body.replace('pub\\\nlish', 'publish'));
  }
});
