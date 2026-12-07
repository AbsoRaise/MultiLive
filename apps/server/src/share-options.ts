export function publicRemoteOrigin(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('远控公网入口必须是自管的 HTTPS 站点源，不可包含账号、路径或查询参数。');
  }
  return url.origin;
}

export function readRemoteOptions(args: string[]) {
  if (args.length === 1 && args[0] === '--remote-control') return { publicOrigin: undefined };
  if (args.length === 3 && args[0] === '--remote-control' && args[1] === '--origin') {
    return { publicOrigin: publicRemoteOrigin(args[2]!) };
  }
  throw new Error('用法：npm run share -- --remote-control [--origin 自管HTTPS站点]。此显式模式不启动临时隧道。');
}

export function parseShareOptions(args: string[]) {
  if (args.includes('--remote-control')) return { mode: 'local' as const, ...readRemoteOptions(args) };
  let viewOnly = false;
  let noOpen = false;
  let provider: 'tunl' | 'pinggy' | undefined;
  for (let i = 0; i < args.length; i++) {
    const value = args[i + 1];
    if (args[i] === '--view-only' && !viewOnly) viewOnly = true;
    else if (args[i] === '--no-open' && !noOpen) noOpen = true;
    else if (args[i] === '--provider' && !provider && (value === 'tunl' || value === 'pinggy')) { provider = value; i++; }
    else throw new Error('用法：npm run share [-- [--provider tunl|pinggy] [--view-only] [--no-open]]');
  }
  return { mode: viewOnly ? 'view' as const : 'remote' as const, provider: provider ?? 'tunl', noOpen };
}
