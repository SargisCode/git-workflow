/**
 * Deterministic commit type suggestion. Pure function, no network, no AI.
 *
 * Rules are checked in order; the first that applies wins and its reason is shown to
 * the user. When no rule applies, there is no suggestion. A suggestion only moves an
 * entry to the top of the menu; the user always makes the choice.
 */

const DOC_FILE = /\.(md|mdx|markdown|rst|adoc|asciidoc|txt)$/i;
const DOC_DIR = /(^|\/)(docs?|documentation)\//i;
const DOC_NAME = /(^|\/)(LICENSE|LICENCE|NOTICE|AUTHORS|CONTRIBUTORS)(\.[a-z]+)?$/i;
const TEST_DIR = /(^|\/)(__tests__|__mocks__|tests?|specs?|e2e|cypress|playwright)\//i;
const TEST_FILE = /\.(test|spec|e2e)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const CI_FILE =
  /^\.github\/workflows\/|^\.gitlab-ci\.ya?ml$|^\.circleci\/|(^|\/)Jenkinsfile$|^azure-pipelines\.ya?ml$|^\.travis\.ya?ml$|^\.buildkite\/|^bitbucket-pipelines\.ya?ml$/;
const BUILD_NAME =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|Dockerfile|docker-compose[^/]*\.ya?ml|compose\.ya?ml|Makefile|\.nvmrc|\.npmrc|\.node-version)$|(^|\/)(vite|webpack|rollup|esbuild|babel|tsup)\.config\.[cm]?[jt]s$|\.dockerfile$/i;

const BRANCH_TYPES = {
  feat: 'feat',
  feature: 'feat',
  features: 'feat',
  fix: 'fix',
  bugfix: 'fix',
  hotfix: 'fix',
  bug: 'fix',
  docs: 'docs',
  doc: 'docs',
  refactor: 'refactor',
  perf: 'perf',
  test: 'test',
  tests: 'test',
  build: 'build',
  ci: 'ci',
  chore: 'chore',
  style: 'style',
  revert: 'revert',
};

export const isDocumentation = (file) =>
  DOC_FILE.test(file) || DOC_DIR.test(file) || DOC_NAME.test(file);
export const isTest = (file) => TEST_DIR.test(file) || TEST_FILE.test(file);
export const isCi = (file) => CI_FILE.test(file);
export const isBuild = (file) => BUILD_NAME.test(file);

const plural = (count) => `${count} staged file${count === 1 ? '' : 's'}`;
/** "all 3 staged files are" / "the staged file is" */
const every = (count, many, one) => (count === 1 ? `the staged file is ${one}` : `all ${plural(count)} are ${many}`);

/**
 * @param {object} input
 * @param {{ status: string, score?: number, path: { text: string } }[]} input.files Staged files.
 * @param {string | null} [input.branch] Current branch name.
 * @param {boolean} [input.whitespaceOnly] Staged diff contains only whitespace changes.
 * @param {string[]} input.types Configured commit types; only these are suggested.
 * @returns {{ type: string, reason: string } | null}
 */
export function suggestCommitType({ files, branch = null, whitespaceOnly = false, types }) {
  if (files.length === 0) return null;
  const paths = files.map((file) => file.path.text);
  const all = (predicate) => paths.every(predicate);
  const n = files.length;

  const rules = [
    () => all(isTest) && { type: 'test', reason: every(n, 'tests', 'a test') },
    () => all(isCi) && { type: 'ci', reason: `all ${plural(n)} are CI configuration` },
    () => all(isDocumentation) && { type: 'docs', reason: every(n, 'documentation', 'documentation') },
    () =>
      all(isBuild) && { type: 'build', reason: `all ${plural(n)} are build or dependency files` },
    () =>
      files.every((file) => file.status === 'R' && file.score === 100) && {
        type: 'refactor',
        reason: 'files were only moved or renamed, without content changes',
      },
    () =>
      whitespaceOnly &&
      files.every((file) => file.status === 'M') && {
        type: 'style',
        reason: 'the staged changes only touch whitespace',
      },
    () => {
      const prefix = /^([A-Za-z]+)[/_-]/.exec(branch ?? '')?.[1]?.toLowerCase();
      const type = prefix ? BRANCH_TYPES[prefix] : undefined;
      return type && { type, reason: `the branch name "${branch}" starts with "${prefix}"` };
    },
  ];

  for (const rule of rules) {
    const suggestion = rule();
    if (suggestion && types.includes(suggestion.type)) return suggestion;
  }
  return null;
}
