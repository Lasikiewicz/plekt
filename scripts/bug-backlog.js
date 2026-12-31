const checkbox = /^\s*-\s*\[([\sxX-])\]\s*(.*)$/;
const topLevelCompleted = /^-\s*\[[xX]\]\s*(.*)$/;
const awaitingTest = /<!--\s*push-awaiting-test:\s*[^\s>][^>]*-->\s*$/;
const reportHeading = /^\[[^\]]+\]\(bugs\/[^\s)]+\.md\)(?: \((?:Hotfix|Next release|Future release)(?:, v[\d.]+)?\))?$/i;
const isOpen = state => typeof state === 'string' && /^[\s-]$/.test(state);

export function hasOpenBugBacklogItems(content) {
  return content.split(/\r?\n/).some(line => isOpen(line.match(checkbox)?.[1]));
}

export function completedTopLevelBugItems(content) {
  return content.split(/\r?\n/).filter(line => topLevelCompleted.test(line));
}

export function blockingBugBacklogItems(content) {
  const items = [];
  const parents = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    while (parents.length && parents.at(-1).indent >= indent) parents.pop();
    const match = line.match(checkbox);
    if (!match) continue;
    const [, state, title] = match;
    const item = { line, indent, state, title: title.trim(), children: [] };
    parents.at(-1)?.children.push(item);
    parents.push(item);
    items.push(item);
  }

  // Classify children first. A report heading only groups retests if at least one is
  // outstanding and all outstanding work below it qualifies for the test exception.
  for (const item of items.slice().reverse()) {
    const hasBlockedChild = item.children.some(child => child.blocking || child.hasBlockedChild);
    const hasRetestChild = item.children.some(child => child.retest || child.hasRetestChild);
    const open = isOpen(item.state);
    const retest = open && awaitingTest.test(item.title);
    const grouping = item.state === '-' && reportHeading.test(item.title) && hasRetestChild && !hasBlockedChild;
    Object.assign(item, { retest, hasRetestChild, hasBlockedChild, blocking: open && !retest && !grouping });
  }
  return items.filter(item => item.blocking).map(item => item.line);
}
