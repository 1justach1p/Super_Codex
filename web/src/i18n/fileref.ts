import { defineStrings } from './index.ts';

// A file the conversation refers to: an attachment, a link to a file in an answer.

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
    'fileref.preview': 'Preview',
    'fileref.openPanel': 'Open in file panel',
    'fileref.openDefault': 'Open with default app',
    'fileref.showInFolder': 'Show in folder',
    'fileref.copyPath': 'Copy path',
    'fileref.copyRelPath': 'Copy relative path',
    'fileref.pathCopied': 'Path copied',
    'fileref.download': 'Download',
    'fileref.missing': 'The file is not there any more.',
    'fileref.outside': 'Only this computer can open files outside the workspaces.',
    'fileref.runnable': 'Programs and scripts are not opened from here. Use “Show in folder” instead.',
    'fileref.cannotOpen': 'The file could not be opened: {reason}',
    'fileref.noPreview': 'No preview for this file',
    'fileref.noPreviewText': 'Open it with its app, or show it in its folder.',
  },
  {
    'zh-CN': {
      'fileref.preview': '预览',
      'fileref.openPanel': '在文件面板中打开',
      'fileref.openDefault': '用默认应用打开',
      'fileref.showInFolder': '在文件夹中显示',
      'fileref.copyPath': '复制路径',
      'fileref.copyRelPath': '复制相对路径',
      'fileref.pathCopied': '已复制路径',
      'fileref.download': '下载',
      'fileref.missing': '文件已经不在了。',
      'fileref.outside': '工作区以外的文件只能在这台电脑上打开。',
      'fileref.runnable': '程序和脚本不会从这里打开，请用“在文件夹中显示”。',
      'fileref.cannotOpen': '无法打开这个文件：{reason}',
      'fileref.noPreview': '这个文件无法预览',
      'fileref.noPreviewText': '可以用它的应用打开，或在文件夹中显示。',
    },
    fr: fr({
      'fileref.preview': 'Aperçu',
      'fileref.openPanel': 'Ouvrir dans le panneau des fichiers',
      'fileref.openDefault': 'Ouvrir avec l’application par défaut',
      'fileref.showInFolder': 'Afficher dans le dossier',
      'fileref.copyPath': 'Copier le chemin',
      'fileref.copyRelPath': 'Copier le chemin relatif',
      'fileref.pathCopied': 'Chemin copié',
      'fileref.download': 'Télécharger',
      'fileref.missing': 'Le fichier n’existe plus.',
      'fileref.outside': 'Seul cet ordinateur peut ouvrir les fichiers situés hors des espaces de travail.',
      'fileref.runnable': 'Les programmes et les scripts ne s’ouvrent pas d’ici. Utilisez « Afficher dans le dossier ».',
      'fileref.cannotOpen': 'Impossible d’ouvrir le fichier : {reason}',
      'fileref.noPreview': 'Pas d’aperçu pour ce fichier',
      'fileref.noPreviewText': 'Ouvrez-le avec son application, ou affichez-le dans son dossier.',
    }),
  },
);
