/**
 * PPE repair 7.4: route-command templates that tried to slip past the 7.1 parser (`openCodeTemplateProgram` at
 * 1004ae8), and safe templates that must keep working. Shared by the local (work.mjs) and remote (runWorkerLoop)
 * worker-path tests in task-7.1/ and by the grammar test here. `bin` is the absolute path of the OpenCode stand-in.
 */
import type { RouteCaseName } from '../task-7.1/fixtures.js';

export interface TemplateCase {
  what: string;
  name: RouteCaseName;
  template: (bin: string) => string;
  /** What the refusal says. */
  detail: RegExp;
}

const ctl: RouteCaseName = 'gateway-controlled-high';
const omit: RouteCaseName = 'gateway-omit';

/** Every case must be refused before a model process starts. */
export const BYPASS_CASES: readonly TemplateCase[] = [
  // The coordinator's three reproductions at 1004ae8 (all ok:true there).
  { what: 'an attached short -m that overrides the checked model (-mopenrouter/other/cheap)', name: ctl, template: (b) => `${b} run {pure} -m {model} {variant} -mopenrouter/other/cheap < {brief}`, detail: /sets the model itself/ },
  { what: 'the literal -mother/model', name: ctl, template: (b) => `${b} run --format json {pure} --print-logs --log-level WARN -m {model} {variant} -mother/model < {brief}`, detail: /sets the model itself/ },
  // Blanks the parser would split at but sh would not (the word would swallow --pure and -m).
  { what: 'a no-break space between {pure} and -m', name: ctl, template: (b) => `${b} run {pure} -m {model} {variant} < {brief}`, detail: /other than printable ASCII, space or tab/ },
  { what: 'a form feed between {pure} and -m', name: ctl, template: (b) => `${b} run {pure}\f-m {model} {variant} < {brief}`, detail: /other than printable ASCII, space or tab/ },
  { what: 'a vertical tab before {variant}', name: ctl, template: (b) => `${b} run {pure} -m {model}\v{variant} < {brief}`, detail: /other than printable ASCII, space or tab/ },
  { what: "a quoted flag name the shell turns into --agent (--ag'ent' alternate)", name: ctl, template: (b) => `${b} run {pure} --ag'ent' alternate -m {model} {variant} < {brief}`, detail: /quotes or escapes a word/ },
  { what: 'an escaped flag name the shell turns into --dir (--d\\ir /tmp/another)', name: omit, template: (b) => `${b} run {pure} --d\\ir /tmp/another -m {model} < {brief}`, detail: /quotes or escapes a word/ },
  // Negative booleans after {pure}.
  { what: '--pure=false after {pure}', name: ctl, template: (b) => `${b} run {pure} --pure=false -m {model} {variant} < {brief}`, detail: /negates or sets a value on a boolean flag/ },
  { what: '--no-pure after {pure}', name: ctl, template: (b) => `${b} run {pure} --no-pure -m {model} {variant} < {brief}`, detail: /negates or sets a value on a boolean flag/ },
  // Other overriding, duplicate and attached forms.
  { what: 'a --model= value after the slot', name: ctl, template: (b) => `${b} run {pure} -m {model} {variant} --model=openrouter/other/cheap < {brief}`, detail: /sets the model itself/ },
  { what: '--model {model} instead of -m {model}', name: ctl, template: (b) => `${b} run {pure} --model {model} {variant} < {brief}`, detail: /takes the model only as -m \{model\}/ },
  { what: 'a second -m {model}', name: ctl, template: (b) => `${b} run {pure} -m {model} -m {model} {variant} < {brief}`, detail: /passes -m more than once/ },
  { what: 'a second pure token', name: omit, template: (b) => `${b} run {pure} --pure -m {model} < {brief}`, detail: /passes pure more than once/ },
  { what: 'a --variant= value on a controlled route', name: ctl, template: (b) => `${b} run {pure} -m {model} {variant} --variant=max < {brief}`, detail: /sets the variant itself/ },
  { what: 'an attached short session flag (-sabc)', name: ctl, template: (b) => `${b} run {pure} -sabc -m {model} {variant} < {brief}`, detail: /flag outside the supported grammar/ },
  { what: 'a --dir= value', name: omit, template: (b) => `${b} run {pure} --dir=/tmp/another -m {model} < {brief}`, detail: /passes --dir, which runs somewhere/ },
  { what: 'a double-quoted --dir value', name: omit, template: (b) => `${b} run {pure} --dir "/tmp/another" -m {model} < {brief}`, detail: /passes --dir, which runs somewhere|quotes or escapes/ },
  { what: 'an unknown flag', name: ctl, template: (b) => `${b} run {pure} --thinking -m {model} {variant} < {brief}`, detail: /flag outside the supported grammar/ },
  // Positional placements and unsupported command forms.
  { what: '-- before the model (ends flag parsing)', name: ctl, template: (b) => `${b} run {pure} -- -m {model} {variant} < {brief}`, detail: /passes --, which ends flag parsing/ },
  { what: 'a positional word before the flags', name: ctl, template: (b) => `${b} run hello {pure} -m {model} {variant} < {brief}`, detail: /passes the word hello, outside the supported grammar/ },
  { what: 'a glob word', name: omit, template: (b) => `${b} run {pure} -m {model} *.json < {brief}`, detail: /passes the word \*\.json/ },
  { what: 'another opencode subcommand (serve)', name: omit, template: (b) => `${b} serve {pure} -m {model} < {brief}`, detail: /runs opencode serve, not opencode run/ },
  { what: 'a second redirection after the brief', name: omit, template: (b) => `${b} run {pure} -m {model} < {brief} > /tmp/out`, detail: /must end with < \{brief\}/ },
  { what: 'no brief on stdin', name: omit, template: (b) => `${b} run {pure} -m {model}`, detail: /must end with < \{brief\}/ },
  { what: 'a --format other than json', name: omit, template: (b) => `${b} run --format default {pure} -m {model} < {brief}`, detail: /--format other than json/ },
];

/** Safe templates inside the grammar: each runs on the bound route (the default template is covered by ROUTE_CASES). */
export const SAFE_CASES: readonly Omit<TemplateCase, 'detail'>[] = [
  { what: 'a literal --pure, reordered, no --format', name: ctl, template: (b) => `${b} run -m {model} --pure {variant} --log-level ERROR < {brief}` },
  { what: 'an omission route without {variant}', name: omit, template: (b) => `${b} run --format json {pure} --print-logs -m {model} < {brief}` },
];
