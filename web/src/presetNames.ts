import { getLocale } from './i18n/index.ts';

// Some presets (and the CC Switch catalogue) are named in Chinese — 智谱, 通义千问, 火山方舟…
// That is right in the Chinese interface; elsewhere they read by the names those vendors use
// abroad. Names not listed here are shown as they are.

const EN: Record<string, string> = {
  '智谱 GLM': 'Zhipu GLM',
  '智谱 GLM API': 'Zhipu GLM API',
  'Zhipu GLM (智谱)': 'Zhipu GLM',
  'Zhipu GLM Team (智谱团队)': 'Zhipu GLM Team',
  '通义千问 Qwen': 'Qwen (Alibaba Cloud)',
  '千问AI平台': 'Qwen AI Platform',
  '千问AI平台 Coding Plan': 'Qwen AI Platform Coding Plan',
  '千问AI平台 Token Plan': 'Qwen AI Platform Token Plan',
  '火山方舟 Doubao': 'Doubao (Volcengine Ark)',
  '火山方舟 (Volcengine)': 'Volcengine Ark',
  '火山 Agent Plan': 'Volcengine Agent Plan',
  '火山 Coding Plan': 'Volcengine Coding Plan',
  '硅基流动 SiliconFlow': 'SiliconFlow',
  '模力方舟': 'MoArk (Gitee AI)',
  '自定义网关': 'Custom gateway',
};

const FR: Record<string, string> = {
  '自定义网关': 'Passerelle personnalisée',
};

/** A provider or preset name in the interface's language. */
export function localName(name: string): string;
export function localName(name: string | undefined): string | undefined;
export function localName(name: string | undefined): string | undefined {
  if (!name) return name;
  const locale = getLocale();
  if (locale === 'zh-CN') return name;
  return (locale === 'fr' ? FR[name] : undefined) ?? EN[name] ?? name;
}
