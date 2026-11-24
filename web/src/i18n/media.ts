import { defineStrings } from './index.ts';

// The player shown for a sound, clip or picture a message points at.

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
    'media.audio': 'audio {ext}',
    'media.play': 'Play',
    'media.pause': 'Pause',
    'media.seek': 'Position',
    'media.showInFolder': 'Show in folder',
    'media.download': 'Download',
    'media.copyPath': 'Copy path',
    'media.pathCopied': 'Path copied',
    'media.missing': 'The file is not there any more.',
    'media.outside': 'Only this computer can play files outside the workspaces.',
    'media.unsupported': 'This {ext} file cannot be played here.',
    'media.cannotOpen': 'The file cannot be opened.',
  },
  {
    'zh-CN': {
      'media.audio': '音频 {ext}',
      'media.play': '播放',
      'media.pause': '暂停',
      'media.seek': '播放进度',
      'media.showInFolder': '在文件夹中显示',
      'media.download': '下载',
      'media.copyPath': '复制路径',
      'media.pathCopied': '已复制路径',
      'media.missing': '文件已经不在了。',
      'media.outside': '工作区以外的文件只能在这台电脑上播放。',
      'media.unsupported': '这里无法播放这个 {ext} 文件。',
      'media.cannotOpen': '无法打开这个文件。',
    },
    fr: fr({
      'media.audio': 'audio {ext}',
      'media.play': 'Lire',
      'media.pause': 'Pause',
      'media.seek': 'Position',
      'media.showInFolder': 'Afficher dans le dossier',
      'media.download': 'Télécharger',
      'media.copyPath': 'Copier le chemin',
      'media.pathCopied': 'Chemin copié',
      'media.missing': 'Le fichier n’existe plus.',
      'media.outside': 'Seul cet ordinateur peut lire les fichiers situés hors des espaces de travail.',
      'media.unsupported': 'Ce fichier {ext} ne peut pas être lu ici.',
      'media.cannotOpen': 'Impossible d’ouvrir le fichier.',
    }),
  },
);
