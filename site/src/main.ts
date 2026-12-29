
// The overview and skill screens keep their identity block in the profile menu.
const sidebarAccount = document.querySelector<HTMLElement>('#sidebar-account');
const accountSource = document.querySelector<HTMLElement>('#dashboard-app, #skills-app');
if (sidebarAccount && accountSource) {
  const moveAccount = () => {
    const account = accountSource.querySelector<HTMLElement>('.dash-account');
    if (account) sidebarAccount.append(account);
  };
  new MutationObserver(moveAccount).observe(accountSource, { childList: true, subtree: true });
  moveAccount();
}
const writeClipboard = async (text: string): Promise<boolean> => {
  // Insecure contexts and some browsers expose no clipboard API at all.
  if (!navigator.clipboard) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return false;
  }
};

const selectContents = (element: HTMLElement) => {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
};

const copyButton = document.querySelector<HTMLButtonElement>('#copy');
const copyStatus = document.querySelector<HTMLElement>('#copy-status');
const installCommand = document.querySelector<HTMLElement>('#install-command');
if (copyButton && copyStatus && installCommand) {
  copyButton.addEventListener('click', async () => {
    if (await writeClipboard(installCommand.textContent ?? '')) {
      copyStatus.textContent = '설치 명령을 복사했습니다.';
      return;
    }
    selectContents(installCommand);
    copyStatus.textContent = "복사하지 못했습니다. 선택된 설치 명령을 직접 복사하세요.";
  });
}

const setupExample = document.querySelector<HTMLSelectElement>('#setup-example');
const dryCommand = document.querySelector<HTMLElement>('#dry-command');
const initCommand = document.querySelector<HTMLElement>('#init-command');
const foregroundCommand = document.querySelector<HTMLElement>('#foreground-command');
if (setupExample && dryCommand && initCommand && foregroundCommand) {
  setupExample.addEventListener('change', () => {
    const runtime = setupExample.value;
    const command = runtime === 'all' ? 'skillar init' : `skillar init --runtime ${runtime}`;
    dryCommand.textContent = `${command} --dry-run`;
    initCommand.textContent = command;
    foregroundCommand.textContent = `${command} --no-service`;
  });
}
