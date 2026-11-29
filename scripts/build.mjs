// 화면 파일만 dist/ 로 복사 (Worker 정적 자산). 테스트 · 서버 코드 · 문서는 빼고.
import { cpSync, rmSync, mkdirSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
cpSync('index.html', 'dist/index.html');
cpSync('assets', 'dist/assets', { recursive: true });
console.log('dist/ ready');
