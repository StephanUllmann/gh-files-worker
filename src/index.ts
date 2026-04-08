import { Hono, Context } from 'hono';
import { cors } from 'hono/cors';
import { Octokit } from '@octokit/rest';

type Bindings = {
  KV: KVNamespace;
  GH_TOKEN: string;
};

const IGNORED_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
]);

const app = new Hono<{ Bindings: Bindings }>();

// Enable CORS so your React frontend can fetch the WebContainer object
app.use('/*', cors());

/**
 * Transforms flat paths into the nested WebContainer object structure.
 * It automatically strips the base prefix so the project sits at the root.
 */
function buildWebContainerTree(
  files: { path: string; content: string }[],
  basePath: string
) {
  const root: any = {};

  const prefix = basePath.endsWith('/') ? basePath : `${basePath}/`;

  for (const file of files) {
    const relativePath = file.path.startsWith(prefix)
      ? file.path.slice(prefix.length)
      : file.path;

    const parts = relativePath.split('/');
    let current = root;

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isFile = i === parts.length - 1;

      if (isFile) {
        current[part] = {
          file: { contents: file.content },
        };
      } else {
        if (!current[part]) {
          current[part] = { directory: {} };
        }
        current = current[part].directory;
      }
    }
  }
  return root;
}

const handleRepoRequest = async (c: Context<{ Bindings: Bindings }>) => {
  const owner = c.req.param('owner')!;
  const repo = c.req.param('repo')!;

  const branch = c.req.param('branch') || 'main';
  const path = c.req.param('path') || '';

  const cacheKey = `repo:${owner}:${repo}:${branch}:${path || 'root'}`;

  const octokit = new Octokit({
    auth: c.env.GH_TOKEN,
    request: { fetch },
  });

  const { value: cachedValue, metadata } = await c.env.KV.getWithMetadata<{
    etag: string;
  }>(cacheKey);

  try {
    const { headers } = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref: branch,
      headers: metadata?.etag ? { 'if-none-match': metadata.etag } : {},
    });

    const newEtag = headers.etag;

    const { data: treeData } = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: branch,
      recursive: 'true',
    });

    const fileSpecs = await Promise.all(
      treeData.tree
        .filter((node) => {
          if (node.type !== 'blob') {
            return false;
          }

          if (path && !node.path?.startsWith(`${path}/`)) {
            return false;
          }

          const fileName = node.path.split('/').pop();
          return !IGNORED_FILES.has(fileName!);
        })
        .map(async (node) => {
          const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${node.path}`;
          const res = await fetch(rawUrl, {
            headers: { Authorization: `token ${c.env.GH_TOKEN}` },
          });

          if (!res.ok) throw new Error(`Failed to fetch ${node.path}`);

          return {
            path: node.path!,
            content: await res.text(),
          };
        })
    );

    const webContainerFiles = buildWebContainerTree(fileSpecs, path);

    await c.env.KV.put(cacheKey, JSON.stringify(webContainerFiles), {
      metadata: { etag: newEtag },
      expirationTtl: 5184000,
    });

    return c.json(webContainerFiles);
  } catch (err: any) {
    if (err.status === 304 && cachedValue) {
      return c.json(JSON.parse(cachedValue));
    }

    console.error(`Error processing ${path || 'root'}:`, err);
    return c.json(
      { error: 'Failed to fetch files', details: err.message },
      500
    );
  }
};

app.get('/files/:owner/:repo', handleRepoRequest); // targets root, defaults to main
app.get('/files/:owner/:repo/:branch', handleRepoRequest); // targets root on a specific branch
app.get('/files/:owner/:repo/:branch/:path{.+}', handleRepoRequest); // targets subdirectories

export default app;
