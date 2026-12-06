/**
 * Vitest 插件：将 Angular 组件的 templateUrl / styleUrl(s) 与内联内容合并。
 * 仅在 Vitest 测试环境生效，不影响 Angular CLI 构建管道。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Plugin } from 'vite';

export function angularComponentInlinePlugin(): Plugin {
  return {
    name: 'vitest-angular-component-inline',
    enforce: 'pre',
    transform(code: string, id: string) {
      if (!id.endsWith('.component.ts') && !id.endsWith('.component.js')) return;
      if (!code.includes('templateUrl') && !code.includes('styleUrl') && !code.includes('styleUrls')) return;

      const dir = dirname(id);
      let result = code;
      const readAsset = (filePath: string): string => {
        const content = readFileSync(resolve(dir, filePath), 'utf-8');
        return content.replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
      };

      // templateUrl: './xxx.html' → template: `<content>`
      result = result.replace(
        /templateUrl\s*:\s*['"]([^'"]+)['"]/g,
        (_match, filePath: string) => {
          try {
            return `template: \`${readAsset(filePath)}\``;
          } catch {
            return _match;
          }
        },
      );

      // styleUrl/styleUrls are extra style sources; never overwrite inline styles.
      const externalStyles: string[] = [];
      const styleUrlsPattern = /styleUrls\s*:\s*\[([^\]]+)\]\s*,?/g;
      const styleUrlPattern = /styleUrl\s*:\s*['"]([^'"]+)['"]\s*,?/g;
      let complete = true;
      result.replace(styleUrlsPattern, (_match, urlList: string) => {
        const urls = urlList.match(/['"]([^'"]+)['"]/g);
        if (!urls) {
          complete = false;
          return _match;
        }
        for (const url of urls) {
          try {
            externalStyles.push(readAsset(url.replace(/['"]/g, '')));
          } catch {
            complete = false;
          }
        }
        return _match;
      });
      result.replace(styleUrlPattern, (_match, filePath: string) => {
        try {
          externalStyles.push(readAsset(filePath));
        } catch {
          complete = false;
        }
        return _match;
      });

      const inlineStyles = /(^|[\s,{])styles\s*:\s*\[/m;
      if (externalStyles.length > 0 && complete) {
        const rendered = externalStyles.map(style => `\`${style}\``).join(', ');
        if (inlineStyles.test(result)) {
          result = result.replace(inlineStyles, (_match, prefix: string) => `${prefix}styles: [${rendered},`);
        } else {
          result = result.replace(
            /(?:styleUrls\s*:\s*\[[^\]]*\]|styleUrl\s*:\s*['"][^'"]+['"])\s*,?/,
            `styles: [${rendered}],`,
          );
        }
        result = result.replace(styleUrlsPattern, '').replace(styleUrlPattern, '');
      }

      if (result !== code) return { code: result, map: null };
      return undefined;
    },
  };
}
