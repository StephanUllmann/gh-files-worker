import { Hono } from 'hono';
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

  // Ensure basePath ends with a slash for clean replacement
  const prefix = basePath.endsWith('/') ? basePath : `${basePath}/`;

  for (const file of files) {
    // Strip the monorepo directory path from the file path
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

app.get('/files/:owner/:repo/:branch/:path{.+}', async (c) => {
  const owner = c.req.param('owner');
  const repo = c.req.param('repo');
  const branch = c.req.param('branch');
  const path = c.req.param('path');

  const cacheKey = `repo:${owner}:${repo}:${branch}:${path}`;

  // Ensure Octokit uses the Worker's native fetch
  const octokit = new Octokit({
    auth: c.env.GH_TOKEN,
    request: { fetch },
  });

  // 1. Get cached data and ETag from KV
  const { value: cachedValue, metadata } = await c.env.KV.getWithMetadata<{
    etag: string;
  }>(cacheKey);

  try {
    // 2. Check GitHub for updates using the stored ETag
    // Hitting the directory path to see if its contents/sub-contents have changed
    const { headers } = await octokit.rest.repos.getContent({
      owner,
      repo,
      path,
      ref: branch,
      headers: metadata?.etag ? { 'if-none-match': metadata.etag } : {},
    });

    const newEtag = headers.etag;

    // 3. Cache Miss: Recursive Fetch & Build
    // Fetch the root tree for the branch recursively
    const { data: treeData } = await octokit.rest.git.getTree({
      owner,
      repo,
      tree_sha: branch,
      recursive: 'true',
    });
    // console.log('TREE DATA:', treeData);

    // 4. Filter for files in our specific subdirectory and fetch contents in parallel
    const fileSpecs = await Promise.all(
      treeData.tree
        .filter((node) => {
          // Must be a file (blob) and must be inside our target directory
          if (node.type !== 'blob' || !node.path?.startsWith(`${path}/`)) {
            return false;
          }

          // Extract just the filename from the path
          const fileName = node.path.split('/').pop();

          // Exclude it if it's in our ignored list
          return !IGNORED_FILES.has(fileName!);
        })
        .map(async (node) => {
          // Fetch directly from raw.githubusercontent for maximum speed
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

    // 5. Build the nested object
    const webContainerFiles = buildWebContainerTree(fileSpecs, path);
    // console.log('CONTAINER FILES:', webContainerFiles);
    // 6. Update KV Cache with a 60-day TTL (5,184,000 seconds)
    await c.env.KV.put(cacheKey, JSON.stringify(webContainerFiles), {
      metadata: { etag: newEtag },
      expirationTtl: 5184000,
    });

    return c.json(webContainerFiles);
  } catch (err: any) {
    // 7. Handle the 304 Not Modified Case
    // Octokit throws an error on 304. We catch it and serve the cache.
    if (err.status === 304 && cachedValue) {
      // console.log('CACHE HIT');
      return c.json(JSON.parse(cachedValue));
    }

    // Log unexpected errors for debugging in the Cloudflare dashboard
    console.error(`Error processing ${path}:`, err);
    return c.json(
      { error: 'Failed to fetch files', details: err.message },
      500
    );
  }
});

export default app;
