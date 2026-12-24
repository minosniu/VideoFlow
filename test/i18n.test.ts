import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const loadI18n = async () =>
  import(pathToFileURL(path.resolve('src/gui/i18n.js')).href);

describe('i18n module', () => {
  it('interpolates plain text without HTML escaping and preserves missing params', async () => {
    const { t } = await loadI18n();
    assert.equal(t('checkout.ok', { sha: '<b>abc</b>' }, 'en-US'), 'Checked out <b>abc</b>');
    assert.equal(t('checkout.ok', {}, 'en-US'), 'Checked out {sha}');
  });

  it('falls back to zh-CN then key when missing', async () => {
    const { t } = await loadI18n();
    assert.equal(t('nonexistent.key', {}, 'en-US'), 'nonexistent.key');
  });

  it('normalizeLang and nextLang handle valid and invalid inputs', async () => {
    const { DEFAULT_LANG, normalizeLang, nextLang } = await loadI18n();
    assert.equal(normalizeLang('en-US'), 'en-US');
    assert.equal(normalizeLang('zh-CN'), 'zh-CN');
    assert.equal(normalizeLang('fr-FR'), DEFAULT_LANG);
    assert.equal(normalizeLang(null), DEFAULT_LANG);
    assert.equal(nextLang('zh-CN'), 'en-US');
    assert.equal(nextLang('en-US'), 'zh-CN');
  });

  it('createLangStore falls back to memory when storage is undefined or throws', async () => {
    const { createLangStore } = await loadI18n();
    const s1 = createLangStore(undefined);
    assert.equal(s1.get(), 'zh-CN');
    s1.set('en-US');
    assert.equal(s1.get(), 'en-US');

    const throwingStorage = {
      getItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('denied');
      },
    };
    const s2 = createLangStore(throwingStorage);
    assert.equal(s2.get(), 'zh-CN');
    s2.set('en-US');
    assert.equal(s2.get(), 'en-US');
  });

  it('zh-CN and en-US have identical key sets', async () => {
    const { MESSAGES } = await loadI18n();
    const zhKeys = Object.keys(MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(MESSAGES['en-US']).sort();
    assert.deepEqual(zhKeys, enKeys);
  });

  it('T6: includes all 7 applied stale/reassign keys and interpolates warning', async () => {
    const { MESSAGES, t } = await loadI18n();
    const required = [
      'applied.staleBadge',
      'applied.staleWarning',
      'applied.reassign',
      'applied.reassignConfirm',
      'applied.reassigned',
      'applied.changedHint',
      'error.APPLIED_RELEASE_REJECTED',
    ];
    for (const k of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], k), `missing zh-CN: ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], k), `missing en-US: ${k}`);
    }
    const msg = t('applied.staleWarning', { count: 1, targets: 'clip1.bin' }, 'en-US');
    assert.match(msg, /1 item\(s\)/);
    assert.match(msg, /clip1\.bin/);
  });

  it('v0.5.14: includes all detached-HEAD save keys and interpolates them', async () => {
    const { MESSAGES, t } = await loadI18n();
    const required = [
      'checkout.detachedSaveHint',
      'save.detachedNotice',
      'save.metaNewBranch',
      'save.confirmNewBranch',
      'save.branchRenamed',
      'cart.savedNewBranch',
      'save.warn.HEAD_ATTACH_FAILED',
      'save.err.BRANCH_NAME_UNAVAILABLE',
      'save.err.BRANCH_EXISTS',
    ];
    for (const k of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], k), `missing zh-CN: ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], k), `missing en-US: ${k}`);
    }
    const notice = t('save.detachedNotice', { sha: 'abc1234', branch: 'draft/20261223-1200-abc1234' }, 'en-US');
    assert.match(notice, /abc1234/);
    assert.match(notice, /draft\/20261223-1200-abc1234/);
    const saved = t('cart.savedNewBranch', { sha: 'def5678', branch: 'draft/20261223-1200-abc1234' }, 'zh-CN');
    assert.match(saved, /def5678/);
    assert.match(saved, /draft\/20261223-1200-abc1234/);
  });

  it('v0.5.16: includes all release.preview.* keys in zh-CN and en-US', async () => {
    const { MESSAGES } = await loadI18n();
    const required = [
      'release.preview.loading',
      'release.preview.unavailable',
      'release.preview.summary',
      'release.preview.base',
      'release.preview.noBase',
      'release.preview.multiBase',
      'release.preview.missingObjects',
      'release.preview.sizeMismatch',
    ];
    for (const k of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], k), `missing zh-CN: ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], k), `missing en-US: ${k}`);
    }
  });

  it('v0.5.17: includes unified graph keys in zh-CN and en-US', async () => {
    const { MESSAGES, t } = await loadI18n();
    const required = [
      'graph.filter.releases',
      'graph.filter.all',
      'graph.legendTag',
      'graph.selectionHidden',
      'graph.showSelection',
      'graph.tagOidMissing',
      'graph.tagDisabled',
      'graph.releasesLoading',
      'graph.releasesEmpty',
      'graph.releasesFailed',
      'graph.retry',
    ];
    for (const k of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], k), `missing zh-CN: ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], k), `missing en-US: ${k}`);
    }
    assert.match(t('graph.selectionHidden', { sha: 'abc1234' }, 'en-US'), /abc1234/);
  });

  it('v0.5.19: includes graph.empty and graph.unbornHead in zh-CN and en-US', async () => {
    const { MESSAGES, t } = await loadI18n();
    for (const k of ['graph.empty', 'graph.unbornHead']) {
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['zh-CN'], k), `missing zh-CN: ${k}`);
      assert.ok(Object.prototype.hasOwnProperty.call(MESSAGES['en-US'], k), `missing en-US: ${k}`);
      assert.notEqual(t(k, {}, 'zh-CN'), k);
      assert.notEqual(t(k, {}, 'en-US'), k);
    }
    assert.equal(t('graph.empty', {}, 'zh-CN'), '暂无提交，等待首次制作');
    assert.equal(t('graph.empty', {}, 'en-US'), 'No commits yet. Waiting for the first production cut.');
    assert.equal(t('graph.unbornHead', {}, 'zh-CN'), '未提交');
    assert.equal(t('graph.unbornHead', {}, 'en-US'), 'unborn');
  });
});
