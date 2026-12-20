import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, createClientFromConfig, createClientFromEnv } from '../src';

describe('Client', () => {
  describe('Defaults', () => {
    const client = new Client({
      url: 'http://127.0.0.1:9050',
      username: 'username',
      password: 'password',
    });

    it('should initialize the class', function () {
      expect(client).toBeInstanceOf(Client);
    });

    it('should expose a safe serializable config snapshot', function () {
      expect(client.toJSON()).toEqual({
        url: 'http://127.0.0.1:9050',
        timeout: 30000,
        retries: 0,
      });
    });

    it('should detect rpc errors with type guard', function () {
      expect(
        Client.isRpcError({
          code: 500,
          message: 'boom',
          name: 'RpcError',
          status: 500,
        })
      ).toBe(true);
      expect(Client.isRpcError({ message: 'not-rpc' })).toBe(false);
    });

    it('should throw when required config is missing', function () {
      expect(() => new Client({ url: '' })).toThrow();
    });

    it('should create configured client with explicit url', function () {
      const configuredClient = createClientFromConfig({
        url: 'http://127.0.0.1:9051',
        username: 'username',
        password: 'password',
      });

      expect(configuredClient.toJSON().url).toBe('http://127.0.0.1:9051');
    });

    it('should return validation error for empty method names', async function () {
      const result = await client.request('');

      expect(Client.isRpcError(result)).toBe(true);
      if (Client.isRpcError(result)) {
        expect(result.type).toBe('ValidationError');
      }
    });

    it('should create client from env url', function () {
      const envClient = createClientFromEnv({
        RPC_URL: 'http://127.0.0.1:9052',
        RPC_USER: 'rpcuser',
        RPC_PASSWORD: 'rpcpassword',
      });

      expect(envClient.toJSON().url).toBe('http://127.0.0.1:9052');
    });

    it('should require RPC_URL in env config', function () {
      expect(() =>
        createClientFromEnv({
          RPC_USER: 'rpcuser',
          RPC_PASSWORD: 'rpcpassword',
        })
      ).toThrow();
    });

    it('should use RPC_URL in env config', function () {
      const envClient = createClientFromEnv({
        RPC_URL: 'http://127.0.0.1:9999',
        RPC_USER: 'rpcuser',
        RPC_PASSWORD: 'rpcpassword',
      });

      expect(envClient.toJSON().url).toBe('http://127.0.0.1:9999');
    });

    it('should parse timeout and retries from env config', function () {
      const envClient = createClientFromEnv({
        RPC_URL: 'http://127.0.0.1:8766',
        RPC_TIMEOUT: '45000',
        RPC_RETRIES: '3',
      });

      expect(envClient.toJSON().timeout).toBe(45000);
      expect(envClient.toJSON().retries).toBe(3);
    });
  });

  describe('Transport', () => {
    let server: http.Server;
    let baseUrl: string;
    let handler: http.RequestListener = (_req, res) => {
      res.writeHead(500);
      res.end();
    };

    beforeAll(async () => {
      server = http.createServer((req, res) => handler(req, res));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    beforeEach(() => {
      handler = (_req, res) => {
        res.writeHead(500);
        res.end();
      };
    });

    function jsonResponse(body: unknown, status = 200) {
      return (_req: http.IncomingMessage, res: http.ServerResponse) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
    }

    it('resolves result for a successful request', async () => {
      handler = jsonResponse({ jsonrpc: '2.0', id: 1, result: 1.5 });
      const client = new Client({ url: baseUrl });

      await expect(client.requestOrThrow('getdifficulty')).resolves.toBe(1.5);
    });

    it('throws RpcError for a JSON-RPC error envelope', async () => {
      handler = jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -5, message: 'Invalid address' },
      });
      const client = new Client({ url: baseUrl });

      await expect(client.requestOrThrow('sendtoaddress')).rejects.toMatchObject({
        message: 'Invalid address',
      });
    });

    it('returns ServerUnreachable when the node is down', async () => {
      const client = new Client({ url: 'http://127.0.0.1:1' });
      const result = await client.request('getinfo');

      expect(Client.isRpcError(result)).toBe(true);
      if (Client.isRpcError(result)) {
        expect(result.status).toBe(503);
        expect(result.type).toBe('ServerUnreachable');
      }
    });

    it('retries then succeeds on a retryable status', async () => {
      let calls = 0;
      handler = (_req, res) => {
        calls++;
        if (calls === 1) {
          res.writeHead(503);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'ok' }));
        }
      };
      const client = new Client({ url: baseUrl, retries: 2, retryDelay: 1 });

      await expect(client.requestOrThrow('ping')).resolves.toBe('ok');
      expect(calls).toBe(2);
    });

    it('does not retry on client errors', async () => {
      let calls = 0;
      handler = (_req, res) => {
        calls++;
        res.writeHead(401);
        res.end();
      };
      const client = new Client({ url: baseUrl, retries: 3, retryDelay: 1 });
      const result = await client.request('getinfo');

      expect(calls).toBe(1);
      expect(Client.isRpcError(result)).toBe(true);
    });

    it('batchRequestOrThrow detects { error } envelope items', async () => {
      handler = jsonResponse([
        { jsonrpc: '2.0', id: 1, result: 1 },
        { jsonrpc: '2.0', id: 2, error: { code: -5, message: 'Method not found' } },
      ]);
      const client = new Client({ url: baseUrl });

      await expect(
        client.batchRequestOrThrow([
          { method: 'getblockcount' },
          { method: 'nonexistent.method' },
        ]),
      ).rejects.toThrow('One or more batch requests failed');
    });

    it('batchRequestOrThrow resolves a clean batch', async () => {
      handler = jsonResponse([
        { jsonrpc: '2.0', id: 1, result: 1 },
        { jsonrpc: '2.0', id: 2, result: 2 },
      ]);
      const client = new Client({ url: baseUrl });

      const results = await client.batchRequestOrThrow([
        { method: 'a' },
        { method: 'b' },
      ]);
      expect(results).toHaveLength(2);
    });
  });
});
