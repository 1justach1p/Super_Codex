import { defineStrings } from './index.ts';

// The lists the pills above the message box open (as in Codex): the calls that failed, wait or
// run, and the files behind the change counts.

/**
 * French typography: U+00A0 before « : » and inside « », U+202F before ? ! ;
 * (write the strings with plain spaces).
 */
const NBSP = String.fromCharCode(0xa0);
const NNBSP = String.fromCharCode(0x202f);
function fr<T extends Record<string, string>>(d: T): T {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(d))
    out[k] = v
      .replace(/ :/g, `${NBSP}:`)
      .replace(/ ([?!;])/g, `${NNBSP}$1`)
      .replace(/« /g, `«${NBSP}`)
      .replace(/ »/g, `${NBSP}»`);
  return out as T;
}

defineStrings(
  {
    'pill.failedShort': 'failed',
    'pill.show': 'Show in the conversation',
    'pill.showEdit': 'Show its last edit in the conversation',
    'pill.stop': 'Stop this call (the turn goes on)',
    'pill.stopUnsupported': 'This agent cannot stop one call on its own: use the stop button to end the whole turn.',
    'pill.openDiff': 'Show the diff',
    'pill.changes.one': '1 file changed',
    'pill.changes.many': '{n} files changed',
    'pill.changes.uncommitted': 'Uncommitted changes in the repository',
    'pill.changes.thread': 'Not a Git repository: the files this conversation changed',
    'pill.changes.none': 'No file changes to list',
    'pill.changes.review': 'Review all changes',
  },
  {
    'zh-CN': {
      'pill.failedShort': '失败',
      'pill.show': '在对话中查看',
      'pill.showEdit': '在对话中查看最后一次修改',
      'pill.stop': '停止这个调用（本轮继续）',
      'pill.stopUnsupported': '这个 Agent 不支持单独停止某个调用，请用停止按钮结束整轮。',
      'pill.openDiff': '查看差异',
      'pill.changes.one': '1 个文件有改动',
      'pill.changes.many': '{n} 个文件有改动',
      'pill.changes.uncommitted': '仓库里未提交的改动',
      'pill.changes.thread': '不是 Git 仓库：这里列出这个对话改过的文件',
      'pill.changes.none': '没有可列出的文件改动',
      'pill.changes.review': '查看全部改动',
    },
    fr: fr({
      'pill.failedShort': 'échec',
      'pill.show': 'Afficher dans la conversation',
      'pill.showEdit': 'Afficher sa dernière modification dans la conversation',
      'pill.stop': 'Arrêter cet appel (le tour continue)',
      'pill.stopUnsupported': 'Cet agent ne sait pas arrêter un seul appel : utilisez le bouton d’arrêt pour finir tout le tour.',
      'pill.openDiff': 'Afficher le diff',
      'pill.changes.one': '1 fichier modifié',
      'pill.changes.many': '{n} fichiers modifiés',
      'pill.changes.uncommitted': 'Modifications non validées du dépôt',
      'pill.changes.thread': 'Pas un dépôt Git : les fichiers modifiés par cette conversation',
      'pill.changes.none': 'Aucune modification de fichier à afficher',
      'pill.changes.review': 'Voir toutes les modifications',
    }),
  },
);
