export const DEFAULT_LANG = 'zh-CN';
export const SUPPORTED_LANGS = ['zh-CN', 'en-US'];
export const LANG_STORAGE_KEY = 'vf_lang';

export const MESSAGES = {
  'zh-CN': {
    'col.commits': '提交',
    'col.assets': '素材',
    'col.cart': '购物车',
    'graph.filter.releases': '仅发布',
    'graph.filter.all': '全部提交',
    'graph.legendTag': '标签胶囊',
    'graph.selectionHidden': '当前选中 {sha} 在仅发布视图中已隐藏',
    'graph.showSelection': '显示全部提交',
    'graph.tagOidMissing': '标签信息不完整，请刷新后重试',
    'graph.tagDisabled': '标签数据未就绪，暂不可切换',
    'graph.releasesLoading': '正在加载发布标签…',
    'graph.releasesEmpty': '暂无发布标签',
    'graph.releasesFailed': '发布标签加载失败，当前仅显示全部提交',
    'graph.retry': '重试',
    'graph.mainlineHint': '主线未确认',
    'graph.empty': '暂无提交，等待首次制作',
    'graph.unbornHead': '未提交',
    'graph.legendAncestry': '── git 祖先',
    'graph.legendReuse': '╌╌ LFS 素材复用',
    'graph.diagSummary': '诊断 ({count})',
    'graph.reuseTitle': '复用明细',
    'graph.reuseMissing': '来源不在历史',
    'cart.baseChanged': '来源版本已切换',
    'cart.apply': 'Apply',
    'cart.save': 'Save ({count})',
    'cart.clear': 'Clear',
    'cart.applied': '已应用：新建 {newFiles}，复用 {reused}',
    'cart.saved': '已保存 {sha}{warning}',
    'cart.savedNewBranch': '已保存 {sha}，并创建新分支 {branch}（HEAD 已切换至该分支）',
    'cart.noChange': '没有变化，未创建提交（所选素材与当前 HEAD 内容一致，若需新建提交请选择与 HEAD 不同的历史版本素材）',
    'save.title': '确认保存',
    'save.messageLabel': '提交信息',
    'save.messagePlaceholder': 'Save selected assets',
    'save.cancel': '取消',
    'save.confirm': '确认并提交',
    'save.confirmNewBranch': '创建分支并提交',
    'save.detachedNotice': '当前处于历史版本（分离 HEAD @{sha}）。确认后将基于该版本创建新分支 {branch} 并提交，HEAD 随后切换到该分支。',
    'save.metaNewBranch': '新分支：{branch}（基于 {sha}）',
    'save.branchRenamed': '分支名已被占用，已改为 {branch}',
    'save.warn.HEAD_ATTACH_FAILED': '已保存到新分支 {branch}，但 HEAD 未能切换：{hint}',
    'save.err.BRANCH_NAME_UNAVAILABLE': '无法生成可用的分支名（可能存在名为 draft 的分支），请重命名后重试',
    'save.err.BRANCH_EXISTS': '分支 {branch} 已被其他操作创建，未提交，请重试',
    'save.renamed': '重命名',
    'save.reuse': '复用',
    'save.applied': '已 Apply',
    'save.untracked': '未跟踪将提交',
    'reconcile.committed': '上次保存已提交：{sha}',
    'reconcile.unknown': '上次保存结果未知，请手动检查：{hint}',
    'checkout.ok': '已切换到 {sha}',
    'checkout.noop': '已在当前版本 {sha}',
    'checkout.detachedWarn': '当前为分离 HEAD',
    'checkout.detachedStatus': '{sha} · detached HEAD ',
    'checkout.detachedSaveHint': 'Save 时将基于此版本自动创建新分支',
    'preview.ariaLabel': '素材预览',
    'preview.closeAria': '关闭预览',
    'preview.missingObject': '本地缺少对象',
    'preview.unsupported': '该格式不支持预览，仍可保存',
    'reuse.ariaLabel': '复用边明细',
    'lang.toggle': 'EN',
    'error.DIRTY_WORKTREE': '工作区存在未提交改动或文件冲突，已取消切换',
    'error.LOCK_BUSY': '仓库正被其他任务占用，请稍后重试',
    'error.TAG_TARGET_MISMATCH': '标签指向已变更，请刷新后重试',
    'error.INVALID_COMMIT': '无效的提交',
    'error.INVALID_REQUEST': '无效的请求',
    'error.FORBIDDEN': '来源校验失败',
    'error.PAYLOAD_TOO_LARGE': '请求体过大',
    'applied.staleBadge': '旧锁定',
    'applied.staleWarning': '{count} 个素材仍被切换 HEAD 前的 Apply 记录锁定在原文件名（{targets}）；该文件已随当前 HEAD 改变，因此报 APPLIED_FILE_CHANGED。',
    'applied.reassign': '重新分配文件名',
    'applied.reassignConfirm': '将解除 {count} 条旧 Apply 记录，并按当前 HEAD 重新分配不冲突的文件名；磁盘上现有文件不会被修改。继续？',
    'applied.reassigned': '已解除 {count} 条旧锁定，计划已更新',
    'applied.changedHint': '已 Apply 的文件在磁盘上被修改，为保护你的改动不能自动重新分配；请恢复该文件或将其移出购物车。',
    'error.APPLIED_RELEASE_REJECTED': '没有可重新分配的旧锁定（文件可能已被手动修改）',
    'release.button': '发布版本',
    'release.title': '创建发布标签',
    'release.target': '目标提交：{sha}',
    'release.existingTags': '已有标签：',
    'release.noTags': '暂无标签',
    'release.tagLabel': '标签名称',
    'release.tagPlaceholder': 'v1.0.0',
    'release.tagRequired': '请输入标签名称',
    'release.messageLabel': '发布说明（可选）',
    'release.messagePlaceholder': 'Release v1.0.0',
    'release.cancel': '取消',
    'release.confirm': '确认发布',
    'release.ok': '已创建标签 {tag} ({sha})',
    'release.refreshFailed': '标签 {tag} 已创建，但刷新视图失败。',
    'release.retryRefresh': '重试刷新',
    'release.preview.loading': '正在加载变更预览…',
    'release.preview.unavailable': '预览暂不可用（仍可创建发布标签）',
    'release.preview.summary': '新增 {added} · 修改 {modified} · 删除 {deleted} · 未变 {unchanged} · 复用 {reused}',
    'release.preview.base': '基线标签：{tags}',
    'release.preview.noBase': '无上游发布标签（按空树对比，全部 LFS 素材计为新增）',
    'release.preview.multiBase': '存在多个并行上游基线（合并结果）',
    'release.preview.missingObjects': '{count} 个 LFS 对象未在本地物化，无法本地播放；仍可继续发布',
    'release.preview.sizeMismatch': '（其中 {count} 个大小不匹配）',
    'error.INVALID_TAG_NAME': '标签名称不合法',
    'error.TAG_EXISTS': '标签已存在',
    'error.TAG_NAME_CONFLICT': '标签名与现有分支冲突',
    'error.TOO_MANY_RELEASES': '发布标签数量已达上限（500）',
    'error.WORKSPACE_MISMATCH': '工作区不匹配，请刷新页面后重试',
    'error.LOCKED': '仓库正被其他任务占用，请稍后重试',
    'error.RELEASE_FAILED': '创建发布标签失败',
    'toolbar.refresh': '刷新',
    'sync.changed': '仓库已有新提交或标签变更',
    'sync.refreshNow': '立即刷新',
    'sync.reauth': '登录已过期，请重新登录后再刷新（购物车内容不会丢失）',
    'deeplink.invalidSha': '链接中的提交 SHA 无效，已回退到当前 HEAD',
    'deeplink.missingSha': '链接中的提交不存在，已回退到当前 HEAD',
    'readonly.badge': '只读审片',
    'readonly.blocked': '当前为只读模式，不可执行写操作',
    'release.previewButton': '发布预览',
  },
  'en-US': {
    'col.commits': 'Commits',
    'col.assets': 'Assets',
    'col.cart': 'Cart',
    'graph.filter.releases': 'Releases Only',
    'graph.filter.all': 'All Commits',
    'graph.legendTag': 'Tag pill',
    'graph.selectionHidden': 'Selected commit {sha} is hidden in Releases Only',
    'graph.showSelection': 'Show All Commits',
    'graph.tagOidMissing': 'Tag info incomplete; refresh and retry',
    'graph.tagDisabled': 'Tag data unavailable; checkout disabled',
    'graph.releasesLoading': 'Loading release tags…',
    'graph.releasesEmpty': 'No release tags yet',
    'graph.releasesFailed': 'Failed to load release tags; showing all commits',
    'graph.retry': 'Retry',
    'graph.mainlineHint': 'Mainline unconfirmed',
    'graph.empty': 'No commits yet. Waiting for the first production cut.',
    'graph.unbornHead': 'unborn',
    'graph.legendAncestry': '── git ancestry',
    'graph.legendReuse': '╌╌ LFS reuse',
    'graph.diagSummary': 'Diagnostics ({count})',
    'graph.reuseTitle': 'Reuse details',
    'graph.reuseMissing': 'Source not in history',
    'cart.baseChanged': 'Base version changed',
    'cart.apply': 'Apply',
    'cart.save': 'Save ({count})',
    'cart.clear': 'Clear',
    'cart.applied': 'Applied: new={newFiles}, reused={reused}',
    'cart.saved': 'Saved {sha}{warning}',
    'cart.savedNewBranch': 'Saved {sha} on new branch {branch} (HEAD is now on this branch)',
    'cart.noChange': 'No changes, commit not created (selected assets match current HEAD).',
    'save.title': 'Confirm Save',
    'save.messageLabel': 'Commit message',
    'save.messagePlaceholder': 'Save selected assets',
    'save.cancel': 'Cancel',
    'save.confirm': 'Confirm & Commit',
    'save.confirmNewBranch': 'Create branch & commit',
    'save.detachedNotice': 'You are on a historical version (detached HEAD @{sha}). Confirming will create branch {branch} from it, commit there, and switch HEAD to it.',
    'save.metaNewBranch': 'New branch: {branch} (from {sha})',
    'save.branchRenamed': 'Branch name was taken; now {branch}',
    'save.warn.HEAD_ATTACH_FAILED': 'Saved to new branch {branch}, but HEAD could not be switched: {hint}',
    'save.err.BRANCH_NAME_UNAVAILABLE': 'No free branch name (a branch named `draft` may exist); rename it and retry',
    'save.err.BRANCH_EXISTS': 'Branch {branch} was created elsewhere; nothing committed, please retry',
    'save.renamed': 'Renamed',
    'save.reuse': 'Reuse',
    'save.applied': 'Applied',
    'save.untracked': 'Untracked (will commit)',
    'reconcile.committed': 'Previous save committed: {sha}',
    'reconcile.unknown': 'Previous save status unknown, check manually: {hint}',
    'checkout.ok': 'Checked out {sha}',
    'checkout.noop': 'Already on {sha}',
    'checkout.detachedWarn': 'Detached HEAD',
    'checkout.detachedStatus': '{sha} · detached HEAD ',
    'checkout.detachedSaveHint': 'Saving will create a new branch from this version',
    'preview.ariaLabel': 'Asset preview',
    'preview.closeAria': 'Close preview',
    'preview.missingObject': 'Local object missing',
    'preview.unsupported': 'Preview not supported for this format; still saveable',
    'reuse.ariaLabel': 'Reuse edge details',
    'lang.toggle': '中文',
    'error.DIRTY_WORKTREE': 'Worktree has uncommitted changes or conflicting files; checkout aborted',
    'error.LOCK_BUSY': 'Repository lock is busy; try again later',
    'error.TAG_TARGET_MISMATCH': 'Tag target changed; refresh and try again',
    'error.INVALID_COMMIT': 'Invalid commit',
    'error.INVALID_REQUEST': 'Invalid request',
    'error.FORBIDDEN': 'Origin check failed',
    'error.PAYLOAD_TOO_LARGE': 'Request body too large',
    'applied.staleBadge': 'Stale lock',
    'applied.staleWarning': '{count} item(s) are still locked to their original name ({targets}) by an Apply made before the HEAD switch; the file now has the current HEAD\'s content, so APPLIED_FILE_CHANGED is reported.',
    'applied.reassign': 'Reassign target name',
    'applied.reassignConfirm': 'Release {count} stale Apply record(s) and reassign a non-conflicting name for the current HEAD? Existing files on disk are not modified.',
    'applied.reassigned': 'Released {count} stale lock(s); plan refreshed',
    'applied.changedHint': 'The applied file was modified on disk; to protect your edits it cannot be reassigned automatically. Restore the file or remove it from the cart.',
    'error.APPLIED_RELEASE_REJECTED': 'No stale lock to reassign (the file may have been edited manually)',
    'release.button': 'Release',
    'release.title': 'Create Release Tag',
    'release.target': 'Target commit: {sha}',
    'release.existingTags': 'Existing tags: ',
    'release.noTags': 'No tags yet',
    'release.tagLabel': 'Tag name',
    'release.tagPlaceholder': 'v1.0.0',
    'release.tagRequired': 'Tag name is required',
    'release.messageLabel': 'Release message (optional)',
    'release.messagePlaceholder': 'Release v1.0.0',
    'release.cancel': 'Cancel',
    'release.confirm': 'Confirm Release',
    'release.ok': 'Created tag {tag} ({sha})',
    'release.refreshFailed': 'Tag {tag} was created, but refreshing the view failed.',
    'release.retryRefresh': 'Retry Refresh',
    'release.preview.loading': 'Loading change preview…',
    'release.preview.unavailable': 'Preview unavailable (you can still create the release tag)',
    'release.preview.summary': 'Added {added} · Modified {modified} · Deleted {deleted} · Unchanged {unchanged} · Reused {reused}',
    'release.preview.base': 'Baseline tags: {tags}',
    'release.preview.noBase': 'No upstream release tag (diffed against empty tree; all LFS assets count as added)',
    'release.preview.multiBase': 'Multiple parallel upstream baselines (merge result)',
    'release.preview.missingObjects': '{count} LFS object(s) are unmaterialized locally and cannot play locally; you can still release',
    'release.preview.sizeMismatch': '({count} with size mismatch)',
    'error.INVALID_TAG_NAME': 'Invalid tag name',
    'error.TAG_EXISTS': 'Tag already exists',
    'error.TAG_NAME_CONFLICT': 'Tag name conflicts with an existing branch',
    'error.TOO_MANY_RELEASES': 'Maximum number of releases reached (500)',
    'error.WORKSPACE_MISMATCH': 'Workspace mismatch; refresh the page and retry',
    'error.LOCKED': 'Repository is locked by another task; try again later',
    'error.RELEASE_FAILED': 'Failed to create release tag',
    'toolbar.refresh': 'Refresh',
    'sync.changed': 'Repository has new commits or tag changes',
    'sync.refreshNow': 'Refresh now',
    'sync.reauth': 'Session expired; sign in again and refresh (your cart is preserved)',
    'deeplink.invalidSha': 'Invalid commit SHA in link; fell back to current HEAD',
    'deeplink.missingSha': 'Commit in link not found; fell back to current HEAD',
    'readonly.badge': 'Read-only',
    'readonly.blocked': 'Server is in read-only mode; write actions are disabled',
    'release.previewButton': 'Release preview',
  },
};

export function normalizeLang(x) {
  return SUPPORTED_LANGS.includes(x) ? x : DEFAULT_LANG;
}

export function nextLang(current) {
  const norm = normalizeLang(current);
  return norm === 'zh-CN' ? 'en-US' : 'zh-CN';
}

export function t(key, params = {}, lang = DEFAULT_LANG) {
  const dict = MESSAGES[normalizeLang(lang)] || MESSAGES[DEFAULT_LANG];
  const fallback = MESSAGES[DEFAULT_LANG];
  const tpl =
    Object.prototype.hasOwnProperty.call(dict, key)
      ? dict[key]
      : Object.prototype.hasOwnProperty.call(fallback, key)
        ? fallback[key]
        : key;
  return String(tpl).replace(/\{(\w+)\}/g, (match, name) => {
    if (params && Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined) {
      return String(params[name]);
    }
    return match;
  });
}

export function createLangStore(storage) {
  let memory = DEFAULT_LANG;
  return {
    get() {
      try {
        if (storage && typeof storage.getItem === 'function') {
          const val = storage.getItem(LANG_STORAGE_KEY);
          if (val !== null && val !== undefined) {
            memory = normalizeLang(val);
            return memory;
          }
        }
      } catch {
        // Fallback to in-memory
      }
      return memory;
    },
    set(lang) {
      memory = normalizeLang(lang);
      try {
        if (storage && typeof storage.setItem === 'function') {
          storage.setItem(LANG_STORAGE_KEY, memory);
        }
      } catch {
        // Fallback to in-memory
      }
      return memory;
    },
  };
}
