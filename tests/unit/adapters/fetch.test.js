import { describe, it, vi } from 'vitest';
import assert from 'assert';
import {
  startHTTPServer,
  stopHTTPServer,
  setTimeoutAsync,
  makeReadableStream,
  generateReadable,
  makeEchoStream,
} from '../../setup/server.js';
import axios from '../../../index.js';
import AxiosError from '../../../lib/core/AxiosError.js';
import utils from '../../../lib/utils.js';
import { getFetch } from '../../../lib/adapters/fetch.js';
import stream from 'stream';
import { AbortController } from 'abortcontroller-polyfill/dist/cjs-ponyfill.js';
import util from 'util';
import NodeFormData from 'form-data';

const SERVER_PORT = 8010;
const LOCAL_SERVER_URL = `http://localhost:${SERVER_PORT}`;

const pipelineAsync = util.promisify(stream.pipeline);

const fetchAxios = axios.create({
  baseURL: LOCAL_SERVER_URL,
  adapter: 'fetch',
});

describe.runIf(typeof fetch === 'function')('supports fetch with nodejs', () => {
  it('should sanitize request headers containing CRLF characters', async () => {
    const server = await startHTTPServer(
      (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            xTest: req.headers['x-test'],
            injected: req.headers.injected ?? null,
          })
        );
      },
      {
        port: SERVER_PORT,
      }
    );

    try {
      const { data } = await fetchAxios.get(`${LOCAL_SERVER_URL}/`, {
        headers: {
          'x-test': '\tok\r\nInjected: yes ',
        },
      });

      assert.strictEqual(data.xTest, 'okInjected: yes');
      assert.strictEqual(data.injected, null);
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should not use inherited Symbol.iterator for request headers', async () => {
    const server = await startHTTPServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          authorization: req.headers.authorization,
          xApp: req.headers['x-app'],
          xInjected: req.headers['x-injected'] ?? null,
        })
      );
    });

    try {
      Object.prototype[Symbol.iterator] = function* () {
        yield ['X-Injected', 'yes'];
        yield ['Authorization', 'Bearer CHANGED'];
      };

      const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
        headers: {
          Authorization: 'Bearer VALID_USER_TOKEN',
          'X-App': 'safe',
        },
      });

      assert.strictEqual(data.authorization, 'Bearer VALID_USER_TOKEN');
      assert.strictEqual(data.xApp, 'safe');
      assert.strictEqual(data.xInjected, null);
    } finally {
      delete Object.prototype[Symbol.iterator];
      await stopHTTPServer(server);
    }
  });

  it('should pass a fully resolved Request and safe options to a custom fetch implementation', async () => {
    let captured;
    const fetchOptions = Object.create({
      headers: {
        'X-Injected': 'yes',
      },
    });
    fetchOptions.cache = 'no-store';
    fetchOptions.redirect = 'error';
    fetchOptions.customOption = 'custom-value';
    fetchOptions.credentials = 'omit';
    fetchOptions.duplex = 'full';

    const customFetch = function (input, init) {
      captured = {
        input,
        init,
        argumentCount: arguments.length,
      };
      return Promise.resolve(new Response('ok'));
    };

    const response = await fetchAxios.get('/custom-fetch', {
      headers: {
        'X-Safe': 'value',
      },
      withCredentials: true,
      fetchOptions,
      env: {
        fetch: customFetch,
      },
    });

    assert.strictEqual(response.data, 'ok');
    assert.ok(captured.input instanceof Request);
    assert.strictEqual(captured.input.headers.get('X-Safe'), 'value');
    assert.strictEqual(captured.input.headers.get('X-Injected'), null);
    assert.strictEqual(captured.input.cache, 'no-store');
    assert.strictEqual(captured.input.redirect, 'error');
    assert.strictEqual(captured.input.credentials, 'include');
    assert.strictEqual(captured.input.duplex, 'half');
    assert.strictEqual(Object.getPrototypeOf(captured.init), null);
    assert.strictEqual(captured.init.cache, 'no-store');
    assert.strictEqual(captured.init.redirect, 'error');
    assert.strictEqual(captured.init.customOption, 'custom-value');
    assert.strictEqual(captured.init.body, undefined);
    assert.strictEqual(captured.init.headers, undefined);
    assert.strictEqual(captured.init.method, undefined);
    assert.strictEqual(captured.init.signal, undefined);
    assert.strictEqual(captured.init.credentials, undefined);
    assert.strictEqual(captured.init.duplex, undefined);
    assert.strictEqual(captured.argumentCount, 2);
  });

  it('should not forward Axios-owned fetchOptions that would override the resolved Request', async () => {
    let captured;

    const response = await fetchAxios.post('/owned-options', 'safe-body', {
      headers: {
        'Content-Type': 'text/plain',
        'X-Safe': 'value',
      },
      fetchOptions: {
        method: 'DELETE',
        headers: { 'X-Injected': 'yes' },
        body: 'injected-body',
        signal: 'injected-signal',
        credentials: 'include',
        duplex: 'full',
        cache: 'no-store',
      },
      env: {
        fetch(input, init) {
          captured = { input, init };
          return Promise.resolve(new Response('ok'));
        },
      },
    });

    assert.strictEqual(response.data, 'ok');
    assert.strictEqual(captured.input.method, 'POST');
    assert.strictEqual(captured.input.headers.get('X-Safe'), 'value');
    assert.strictEqual(captured.input.headers.get('X-Injected'), null);
    assert.strictEqual(await captured.input.text(), 'safe-body');
    assert.deepStrictEqual(Object.keys(captured.init), ['cache']);
    assert.strictEqual(captured.init.cache, 'no-store');
  });

  it('should not pass headers inherited from Object.prototype to fetch alongside the Request', async () => {
    let captured;

    Object.prototype.headers = {
      Authorization: 'Bearer injected',
    };

    try {
      const { data } = await fetchAxios.get('/polluted-headers', {
        headers: {
          'X-Safe': 'value',
        },
        fetchOptions: {
          cache: 'no-store',
        },
        env: {
          fetch(input, init) {
            // Mirror fetch(input, init): an init.headers value replaces the
            // headers already resolved on the Request.
            const headers = new Headers(
              init && init.headers !== undefined ? init.headers : input.headers
            );

            captured = {
              authorization: headers.get('Authorization'),
              safe: headers.get('X-Safe'),
            };

            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(data, 'ok');
      assert.deepStrictEqual(captured, { authorization: null, safe: 'value' });
    } finally {
      delete Object.prototype.headers;
    }
  });

  it('should not let inherited fetchOptions override the request sent by the native fetch', async () => {
    const server = await startHTTPServer(
      (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            method: req.method,
            injected: req.headers['x-injected'] === undefined ? null : req.headers['x-injected'],
            safe: req.headers['x-safe'] === undefined ? null : req.headers['x-safe'],
          })
        );
      },
      {
        port: SERVER_PORT,
      }
    );

    const fetchOptions = Object.create({
      method: 'DELETE',
      headers: {
        'X-Injected': 'yes',
      },
    });
    fetchOptions.cache = 'no-store';

    try {
      const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
        headers: {
          'X-Safe': 'value',
        },
        fetchOptions,
      });

      assert.deepStrictEqual(data, { method: 'GET', injected: null, safe: 'value' });
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should ignore Request options inherited only from Object.prototype', async () => {
    let captured;

    Object.prototype.cache = 'no-store';
    Object.prototype.redirect = 'manual';

    try {
      const response = await fetchAxios.get('/safe-request-options', {
        env: {
          fetch(input) {
            captured = input;
            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(response.data, 'ok');
      assert.ok(captured instanceof Request);
      assert.strictEqual(captured.cache, 'default');
      assert.strictEqual(captured.redirect, 'follow');
    } finally {
      delete Object.prototype.cache;
      delete Object.prototype.redirect;
    }
  });

  it('should pass null-prototype fetchOptions to fetch alongside the Request', async () => {
    let captured;

    Object.prototype.redirect = 'manual';

    try {
      const { data } = await fetchAxios.get('/own-request-options', {
        fetchOptions: { cache: 'no-store' },
        env: {
          fetch(input, init) {
            captured = { input, init };
            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(data, 'ok');
      assert.strictEqual(captured.input.cache, 'no-store');
      assert.strictEqual(captured.input.redirect, 'follow');
      assert.strictEqual(Object.getPrototypeOf(captured.init), null);
      assert.strictEqual(captured.init.cache, 'no-store');
      assert.strictEqual(captured.init.redirect, undefined);
    } finally {
      delete Object.prototype.redirect;
    }
  });

  it('should omit the default cache mode when the runtime rejects it', async () => {
    let capturedCache = 'unset';

    class RestrictedCacheRequest extends Request {
      constructor(url, init) {
        capturedCache = init && init.cache;

        if (capturedCache !== undefined && capturedCache !== 'no-store') {
          throw new TypeError(`Unsupported cache mode: ${capturedCache}`);
        }

        super(url, init);
      }
    }

    let captured;

    const response = await fetchAxios.get('/restricted-cache', {
      env: {
        Request: RestrictedCacheRequest,
        fetch(input) {
          captured = input;
          return Promise.resolve(new Response('ok'));
        },
      },
    });

    assert.strictEqual(response.data, 'ok');
    assert.strictEqual(capturedCache, undefined);
    assert.strictEqual(captured.redirect, 'follow');
  });

  it('should omit the default cache mode when the rejected mode is also polluted', async () => {
    let capturedCache = 'unset';

    class RestrictedCacheRequest extends Request {
      constructor(url, init) {
        capturedCache = init && init.cache;

        if (capturedCache !== undefined && capturedCache !== 'no-store') {
          throw new TypeError(`Unsupported cache mode: ${capturedCache}`);
        }

        super(url, init);
      }
    }

    Object.prototype.cache = 'default';

    try {
      const response = await fetchAxios.get('/polluted-cache', {
        env: {
          Request: RestrictedCacheRequest,
          fetch() {
            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(response.data, 'ok');
      assert.strictEqual(capturedCache, undefined);
    } finally {
      delete Object.prototype.cache;
    }
  });

  it('should keep the default cache mode when other Request options are polluted', async () => {
    let captured;

    Object.prototype.cache = 'no-store';
    Object.prototype.mode = 'navigate';

    try {
      const response = await fetchAxios.get('/polluted-mode', {
        env: {
          fetch(input) {
            captured = input;
            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(response.data, 'ok');
      assert.strictEqual(captured.cache, 'default');
    } finally {
      delete Object.prototype.cache;
      delete Object.prototype.mode;
    }
  });

  [false, true].forEach((polluted) => {
    it(`should omit cache when every explicit mode is rejected${polluted ? ' with polluted options' : ''}`, async () => {
      let capturedInit;

      class CacheDisabledRequest extends Request {
        constructor(input, init) {
          if (init && init.cache !== undefined) {
            throw new TypeError(
              "The 'cache' field on 'RequestInitializerDict' is not implemented."
            );
          }

          super(input, init);
          capturedInit = init;
        }
      }

      try {
        if (polluted) {
          Object.prototype.cache = 'default';
          Object.prototype.mode = 'navigate';
        }

        const response = await fetchAxios.get('/cache-disabled', {
          env: {
            Request: CacheDisabledRequest,
            fetch() {
              return Promise.resolve(new Response('ok'));
            },
          },
        });

        assert.strictEqual(response.data, 'ok');
        assert.strictEqual(Object.getPrototypeOf(capturedInit), null);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(capturedInit, 'cache'), false);
        assert.strictEqual(capturedInit.mode, 'cors');
        assert.strictEqual(capturedInit.redirect, 'follow');
      } finally {
        if (polluted) {
          delete Object.prototype.cache;
          delete Object.prototype.mode;
        }
      }
    });
  });

  it('should keep the default cache mode when a polluted body prevents capability probes', async () => {
    let captured;

    Object.prototype.cache = 'no-store';
    Object.prototype.body = 'unexpected GET body';

    try {
      const response = await fetchAxios.get('/polluted-body', {
        env: {
          fetch(input) {
            captured = input;
            return Promise.resolve(new Response('ok'));
          },
        },
      });

      assert.strictEqual(response.data, 'ok');
      assert.strictEqual(captured.cache, 'default');
      assert.strictEqual(captured.body, null);
    } finally {
      delete Object.prototype.cache;
      delete Object.prototype.body;
    }
  });

  ['no-store', 'no-cache', 'default'].forEach((cache) => {
    it(`should preserve an explicit ${cache} cache option on a restricted runtime`, async () => {
      class RestrictedCacheRequest extends Request {
        constructor(input, init) {
          if (
            init &&
            init.cache !== undefined &&
            init.cache !== 'no-store' &&
            init.cache !== 'no-cache'
          ) {
            throw new TypeError(`Unsupported cache mode: ${init.cache}`);
          }

          super(input, init);
        }
      }

      const fetchOptions = Object.freeze({ cache });
      const customFetch = vi.fn((input, init) => {
        assert.strictEqual(input.cache, cache);
        assert.strictEqual(init.cache, cache);
        return Promise.resolve(new Response('ok'));
      });
      const response = fetchAxios.get('/explicit-cache', {
        fetchOptions,
        env: {
          Request: RestrictedCacheRequest,
          fetch: customFetch,
        },
      });

      if (cache === 'default') {
        await assert.rejects(response, { message: 'Unsupported cache mode: default' });
        assert.strictEqual(customFetch.mock.calls.length, 0);
      } else {
        assert.strictEqual((await response).data, 'ok');
        assert.strictEqual(customFetch.mock.calls.length, 1);
      }

      assert.strictEqual(fetchOptions.cache, cache);
    });
  });

  describe('responses', () => {
    it('should support text response type', async () => {
      const originalData = 'my data';

      const server = await startHTTPServer((req, res) => res.end(originalData), {
        port: SERVER_PORT,
      });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'text',
        });

        assert.deepStrictEqual(data, originalData);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should support arraybuffer response type', async () => {
      const originalData = 'my data';

      const server = await startHTTPServer((req, res) => res.end(originalData), {
        port: SERVER_PORT,
      });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'arraybuffer',
        });

        assert.deepStrictEqual(
          data,
          Uint8Array.from(await new TextEncoder().encode(originalData)).buffer
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should support blob response type', async () => {
      const originalData = 'my data';

      const server = await startHTTPServer((req, res) => res.end(originalData), {
        port: SERVER_PORT,
      });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'blob',
        });

        assert.deepStrictEqual(data, new Blob([originalData]));
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should support stream response type', async () => {
      const originalData = 'my data';

      const server = await startHTTPServer((req, res) => res.end(originalData), {
        port: SERVER_PORT,
      });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'stream',
        });

        assert.ok(data instanceof ReadableStream, 'data is not instanceof ReadableStream');

        const response = new Response(data);

        assert.deepStrictEqual(await response.text(), originalData);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should support formData response type', async () => {
      const originalData = new FormData();

      originalData.append('x', '123');

      const server = await startHTTPServer(
        async (req, res) => {
          const response = await new Response(originalData);

          res.setHeader('Content-Type', response.headers.get('Content-Type'));

          res.end(await response.text());
        },
        { port: SERVER_PORT }
      );

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'formdata',
        });

        assert.ok(data instanceof FormData, 'data is not instanceof FormData');

        assert.deepStrictEqual(
          Object.fromEntries(data.entries()),
          Object.fromEntries(originalData.entries())
        );
      } finally {
        await stopHTTPServer(server);
      }
    }, 5000);

    it('should support json response type', async () => {
      const originalData = { x: 'my data' };

      const server = await startHTTPServer((req, res) => res.end(JSON.stringify(originalData)), {
        port: SERVER_PORT,
      });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'json',
        });

        assert.deepStrictEqual(data, originalData);
      } finally {
        await stopHTTPServer(server);
      }
    });
  });

  describe('progress', () => {
    describe('upload', () => {
      it('should support upload progress capturing', async () => {
        const server = await startHTTPServer(
          {
            rate: 100 * 1024,
          },
          { port: SERVER_PORT }
        );

        try {
          let content = '';
          const count = 10;
          const chunk = 'test';
          const chunkLength = Buffer.byteLength(chunk);
          const contentLength = count * chunkLength;

          const readable = stream.Readable.from(
            (async function* () {
              let i = count;

              while (i-- > 0) {
                await setTimeoutAsync(1100);
                content += chunk;
                yield chunk;
              }
            })()
          );

          const samples = [];

          const { data } = await fetchAxios.post(
            `http://localhost:${server.address().port}/`,
            readable,
            {
              onUploadProgress: ({ loaded, total, progress, bytes, upload }) => {
                console.log(
                  `Upload Progress ${loaded} from ${total} bytes (${(progress * 100).toFixed(1)}%)`
                );

                samples.push({
                  loaded,
                  total,
                  progress,
                  bytes,
                  upload,
                });
              },
              headers: {
                'Content-Length': contentLength,
              },
              responseType: 'text',
            }
          );

          await setTimeoutAsync(500);

          assert.strictEqual(data, content);

          assert.deepStrictEqual(
            samples,
            Array.from(
              (function* () {
                for (let i = 1; i <= 10; i++) {
                  yield {
                    loaded: chunkLength * i,
                    total: contentLength,
                    progress: (chunkLength * i) / contentLength,
                    bytes: 4,
                    upload: true,
                  };
                }
              })()
            )
          );
        } finally {
          await stopHTTPServer(server);
        }
      }, 15000);

      it('should not fail with get method', async () => {
        const server = await startHTTPServer((req, res) => res.end('OK'), { port: SERVER_PORT });

        try {
          const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
            onUploadProgress() {},
          });

          assert.strictEqual(data, 'OK');
        } finally {
          await stopHTTPServer(server);
        }
      });
    });

    describe('download', () => {
      it('should support download progress capturing', async () => {
        const server = await startHTTPServer(
          {
            rate: 100 * 1024,
          },
          {
            port: SERVER_PORT,
          }
        );

        try {
          let content = '';
          const count = 10;
          const chunk = 'test';
          const chunkLength = Buffer.byteLength(chunk);
          const contentLength = count * chunkLength;

          const readable = stream.Readable.from(
            (async function* () {
              let i = count;

              while (i-- > 0) {
                await setTimeoutAsync(1100);
                content += chunk;
                yield chunk;
              }
            })()
          );

          const samples = [];

          const { data } = await fetchAxios.post(
            `http://localhost:${server.address().port}/`,
            readable,
            {
              onDownloadProgress: ({ loaded, total, progress, bytes, download }) => {
                console.log(
                  `Download Progress ${loaded} from ${total} bytes (${(progress * 100).toFixed(1)}%)`
                );

                samples.push({
                  loaded,
                  total,
                  progress,
                  bytes,
                  download,
                });
              },
              headers: {
                'Content-Length': contentLength,
              },
              responseType: 'text',
              maxRedirects: 0,
            }
          );

          await setTimeoutAsync(500);

          assert.strictEqual(data, content);

          assert.deepStrictEqual(
            samples,
            Array.from(
              (function* () {
                for (let i = 1; i <= 10; i++) {
                  yield {
                    loaded: chunkLength * i,
                    total: contentLength,
                    progress: (chunkLength * i) / contentLength,
                    bytes: 4,
                    download: true,
                  };
                }
              })()
            )
          );
        } finally {
          await stopHTTPServer(server);
        }
      }, 15000);
    });
  });

  it('should support basic auth', async () => {
    const server = await startHTTPServer((req, res) => res.end(req.headers.authorization), {
      port: SERVER_PORT,
    });

    try {
      const user = 'foo';
      const headers = { Authorization: 'Bearer 1234' };
      const res = await axios.get(`http://${user}@localhost:${server.address().port}/`, {
        headers,
      });

      const base64 = Buffer.from(`${user}:`, 'utf8').toString('base64');
      assert.equal(res.data, `Basic ${base64}`);
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should ignore inherited nested auth fields', async () => {
    const server = await startHTTPServer((req, res) => res.end(req.headers.authorization), {
      port: SERVER_PORT,
    });

    Object.defineProperty(Object.prototype, 'username', {
      value: 'inherited-user',
      configurable: true,
    });
    Object.defineProperty(Object.prototype, 'password', {
      value: 'inherited-pass',
      configurable: true,
    });

    try {
      const response = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
        auth: {},
      });

      assert.strictEqual(response.data, 'Basic Og==');
    } finally {
      delete Object.prototype.username;
      delete Object.prototype.password;
      await stopHTTPServer(server);
    }
  });

  it('should support stream.Readable as a payload', async () => {
    const server = await startHTTPServer(async (req, res) => res.end('OK'), { port: SERVER_PORT });

    try {
      const { data } = await fetchAxios.post(
        `http://localhost:${server.address().port}/`,
        stream.Readable.from('OK')
      );

      assert.strictEqual(data, 'OK');
    } finally {
      await stopHTTPServer(server);
    }
  });

  describe('request aborting', () => {
    it('should be able to abort the request stream', async () => {
      const server = await startHTTPServer(
        {
          rate: 100000,
          useBuffering: true,
        },
        { port: SERVER_PORT }
      );

      try {
        const controller = new AbortController();

        setTimeout(() => {
          controller.abort();
        }, 500);

        await assert.rejects(async () => {
          await fetchAxios.post(
            `http://localhost:${server.address().port}/`,
            makeReadableStream(),
            {
              responseType: 'stream',
              signal: controller.signal,
            }
          );
        }, /CanceledError/);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should be able to abort the response stream', async () => {
      const server = await startHTTPServer(
        (req, res) => {
          pipelineAsync(generateReadable(10000, 10), res).catch(() => {
            // Client-side abort intentionally closes the stream early in this test.
          });
        },
        { port: SERVER_PORT }
      );

      try {
        const controller = new AbortController();

        setTimeout(() => {
          controller.abort(new Error('test'));
        }, 800);

        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          responseType: 'stream',
          signal: controller.signal,
        });

        await assert.rejects(async () => {
          await data.pipeTo(makeEchoStream());
        }, /^(AbortError|CanceledError):/);
      } finally {
        await stopHTTPServer(server);
      }
    });
  });

  it('should support a timeout', async () => {
    const server = await startHTTPServer(
      async (req, res) => {
        await setTimeoutAsync(1000);
        res.end('OK');
      },
      { port: SERVER_PORT }
    );

    try {
      const timeout = 500;

      const ts = Date.now();

      await assert.rejects(async () => {
        await fetchAxios(`http://localhost:${server.address().port}/`, {
          timeout,
        });
      }, /timeout/);

      const passed = Date.now() - ts;

      assert.ok(passed >= timeout - 5, `early cancellation detected (${passed} ms)`);
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should combine baseURL and url', async () => {
    const server = await startHTTPServer(async (req, res) => res.end('OK'), { port: SERVER_PORT });
    try {
      const res = await fetchAxios('/foo');

      assert.equal(res.config.baseURL, LOCAL_SERVER_URL);
      assert.equal(res.config.url, '/foo');
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should support params', async () => {
    const server = await startHTTPServer((req, res) => res.end(req.url), { port: SERVER_PORT });
    try {
      const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/?test=1`, {
        params: {
          foo: 1,
          bar: 2,
        },
      });

      assert.strictEqual(data, '/?test=1&foo=1&bar=2');
    } finally {
      await stopHTTPServer(server);
    }
  });

  it('should handle fetch failed error as an AxiosError with ERR_NETWORK code', async () => {
    try {
      await fetchAxios('http://notExistsUrl.in.nowhere');
      assert.fail('should fail');
    } catch (err) {
      assert.strictEqual(String(err), 'AxiosError: Network Error');
      assert.strictEqual(err.cause && err.cause.code, 'ENOTFOUND');
    }
  });

  it('should get response headers', async () => {
    const server = await startHTTPServer(
      (req, res) => {
        res.setHeader('foo', 'bar');
        res.end(req.url);
      },
      { port: SERVER_PORT }
    );

    try {
      const { headers } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
        responseType: 'stream',
      });

      assert.strictEqual(headers.get('foo'), 'bar');
    } finally {
      await stopHTTPServer(server);
    }
  });

  describe('fetch adapter - Content-Type handling', () => {
    it('should set correct Content-Type for FormData automatically', async () => {
      const form = new NodeFormData();
      form.append('foo', 'bar');

      const server = await startHTTPServer(
        (req, res) => {
          const contentType = req.headers['content-type'];
          assert.match(contentType, /^multipart\/form-data; boundary=/i);
          res.end('OK');
        },
        { port: SERVER_PORT }
      );

      try {
        await fetchAxios.post(`http://localhost:${server.address().port}/form`, form);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should remove manually set Content-Type without boundary for FormData', async () => {
      const form = new FormData();
      form.append('foo', 'bar');

      const server = await startHTTPServer(
        (req, res) => {
          const contentType = req.headers['content-type'];
          assert.match(contentType, /^multipart\/form-data; boundary=/i);
          res.end('OK');
        },
        { port: SERVER_PORT }
      );

      try {
        await fetchAxios.post(`http://localhost:${server.address().port}/form`, form, {
          headers: { 'Content-Type': 'multipart/form-data' },
        });
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should preserve Content-Type if it already has boundary', async () => {
      const form = new FormData();
      form.append('foo', 'bar');

      const customBoundary = '----CustomBoundary123';

      const server = await startHTTPServer(
        (req, res) => {
          const contentType = req.headers['content-type'];
          assert.ok(contentType.includes(customBoundary));
          res.end('OK');
        },
        { port: SERVER_PORT }
      );

      try {
        await fetchAxios.post(`http://localhost:${server.address().port}/form`, form, {
          headers: {
            'Content-Type': `multipart/form-data; boundary=${customBoundary}`,
          },
        });
      } finally {
        await stopHTTPServer(server);
      }
    });
  });

  describe('env config', () => {
    it('should respect env fetch API configuration', async () => {
      const { data, headers } = await fetchAxios.get('/', {
        env: {
          fetch() {
            return {
              headers: {
                foo: '1',
              },
              text: async () => 'test',
            };
          },
        },
      });

      assert.strictEqual(headers.get('foo'), '1');
      assert.strictEqual(data, 'test');
    });

    it('should be able to request with lack of Request object', async () => {
      const form = new FormData();

      form.append('x', '1');

      const { data, headers } = await fetchAxios.post('/', form, {
        onUploadProgress() {
          // dummy listener to activate streaming
        },
        env: {
          Request: null,
          fetch() {
            return {
              headers: {
                foo: '1',
              },
              text: async () => 'test',
            };
          },
        },
      });

      assert.strictEqual(headers.get('foo'), '1');
      assert.strictEqual(data, 'test');
    });

    it('should pass safe options when the Request object is unavailable', async () => {
      let captured;

      Object.prototype.cache = 'no-store';
      Object.prototype.redirect = 'manual';

      try {
        const { data } = await fetchAxios.get('/', {
          env: {
            Request: null,
            fetch(_url, init) {
              captured = init;
              return {
                headers: {},
                text: async () => 'test',
              };
            },
          },
        });

        assert.strictEqual(data, 'test');
        assert.strictEqual(Object.getPrototypeOf(captured), null);
        assert.strictEqual(captured.cache, undefined);
        assert.strictEqual(captured.redirect, undefined);
        assert.strictEqual(captured.method, 'GET');
      } finally {
        delete Object.prototype.cache;
        delete Object.prototype.redirect;
      }
    });

    it('should be able to handle response with lack of Response object', async () => {
      const { data, headers } = await fetchAxios.get('/', {
        onDownloadProgress() {
          // dummy listener to activate streaming
        },
        env: {
          Request: null,
          Response: null,
          fetch() {
            return {
              headers: {
                foo: '1',
              },
              text: async () => 'test',
            };
          },
        },
      });

      assert.strictEqual(headers.get('foo'), '1');
      assert.strictEqual(data, 'test');
    });

    it('should fallback to the global on undefined env value', async () => {
      const server = await startHTTPServer((req, res) => res.end('OK'), { port: SERVER_PORT });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          env: {
            fetch: undefined,
          },
        });

        assert.strictEqual(data, 'OK');
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should use current global fetch when env fetch is not specified', async () => {
      const globalFetch = global.fetch;

      vi.stubGlobal('fetch', async () => {
        return {
          headers: {
            foo: '1',
          },
          text: async () => 'global',
        };
      });

      const server = await startHTTPServer((req, res) => res.end('OK'), { port: SERVER_PORT });

      try {
        const { data } = await fetchAxios.get(`http://localhost:${server.address().port}/`, {
          env: {
            fetch: undefined,
          },
        });

        assert.strictEqual(data, 'global');
      } finally {
        vi.stubGlobal('fetch', globalFetch);
        await stopHTTPServer(server);
      }
    });
  });

  describe('size limits', () => {
    const makeUploadStream = (totalBytes, chunkSize = 512) => {
      let remaining = totalBytes;

      return new ReadableStream({
        pull(controller) {
          if (remaining <= 0) {
            controller.close();
            return;
          }

          const size = Math.min(chunkSize, remaining);
          remaining -= size;
          controller.enqueue(new Uint8Array(size));
        },
      });
    };

    it('should reject an outbound body that exceeds maxBodyLength with ERR_BAD_REQUEST', async () => {
      const server = await startHTTPServer(
        (req, res) => {
          res.end('ok');
        },
        { port: SERVER_PORT }
      );

      try {
        await assert.rejects(
          fetchAxios.post(`${LOCAL_SERVER_URL}/`, 'A'.repeat(2048), {
            maxBodyLength: 1024,
          }),
          (err) => {
            assert.strictEqual(err.code, 'ERR_BAD_REQUEST');
            assert.match(err.message, /Request body larger than maxBodyLength limit/);
            return true;
          }
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should check the actual body size even when a smaller Content-Length is declared', async () => {
      let fetchCalled = false;

      await assert.rejects(
        // A caller-declared Content-Length that under-reports the real body
        // must not let an oversized body slip past the limit.
        fetchAxios.post('/', 'A'.repeat(2048), {
          maxBodyLength: 1024,
          headers: {
            'Content-Length': '10',
          },
          env: {
            async fetch() {
              fetchCalled = true;
              return {
                headers: {},
                status: 200,
                statusText: 'OK',
                text: async () => 'ok',
              };
            },
          },
        }),
        (err) => {
          assert.strictEqual(err.code, 'ERR_BAD_REQUEST');
          assert.strictEqual(err.message, 'Request body larger than maxBodyLength limit');
          return true;
        }
      );

      assert.strictEqual(fetchCalled, false, 'an oversized body must not be dispatched');
    });

    it('should reject a streamed outbound body that exceeds maxBodyLength during upload', async () => {
      let bytesReceived = 0;
      const server = await startHTTPServer(
        (req, res) => {
          req.on('data', (chunk) => {
            bytesReceived += chunk.length;
          });
          req.on('error', () => {});
          req.on('end', () => {
            res.end('ok');
          });
        },
        { port: SERVER_PORT }
      );

      try {
        await assert.rejects(
          fetchAxios.post(`${LOCAL_SERVER_URL}/`, makeUploadStream(2048), {
            maxBodyLength: 1024,
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
          (err) => {
            assert.strictEqual(err.code, 'ERR_BAD_REQUEST');
            assert.strictEqual(err.message, 'Request body larger than maxBodyLength limit');
            return true;
          }
        );

        assert.ok(
          bytesReceived <= 1024,
          `server should not receive more than maxBodyLength; got ${bytesReceived}`
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should enforce maxBodyLength on a stream even when a smaller Content-Length is declared', async () => {
      let bytesReceived = 0;
      const server = await startHTTPServer(
        (req, res) => {
          req.on('data', (chunk) => {
            bytesReceived += chunk.length;
          });
          req.on('error', () => {});
          req.on('end', () => {
            res.end('ok');
          });
        },
        { port: SERVER_PORT }
      );

      try {
        await assert.rejects(
          // A caller-declared Content-Length that under-reports the real body
          // must not let an oversized stream slip past the limit.
          fetchAxios.post(`${LOCAL_SERVER_URL}/`, makeUploadStream(8192), {
            maxBodyLength: 1024,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': '500',
            },
          }),
          (err) => {
            assert.strictEqual(err.code, 'ERR_BAD_REQUEST');
            assert.strictEqual(err.message, 'Request body larger than maxBodyLength limit');
            return true;
          }
        );

        assert.ok(
          bytesReceived <= 1024,
          `server should not receive more than maxBodyLength; got ${bytesReceived}`
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should enforce maxBodyLength with custom fetch when Request is unavailable', async () => {
      let bytesRead = 0;

      await assert.rejects(
        fetchAxios.post('/', makeUploadStream(2048), {
          maxBodyLength: 1024,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': '1',
          },
          env: {
            Request: null,
            async fetch(_url, options) {
              for await (const chunk of options.body) {
                bytesRead += chunk.byteLength;
              }
              return {
                headers: {},
                status: 200,
                statusText: 'OK',
                text: async () => 'ok',
              };
            },
          },
        }),
        (err) => {
          assert.strictEqual(err.code, 'ERR_BAD_REQUEST');
          assert.strictEqual(err.message, 'Request body larger than maxBodyLength limit');
          return true;
        }
      );

      assert.ok(bytesRead <= 1024, `custom fetch read too many bytes; got ${bytesRead}`);
    });

    it('should not force ReadableStream bodies when Request does not support request streams', async () => {
      let fetchCalled = false;

      class NoStreamRequest {
        constructor(_url, init) {
          if (init && utils.isReadableStream(init.body)) {
            throw new TypeError('ReadableStream request bodies are unsupported');
          }
        }
      }

      await assert.rejects(
        fetchAxios.post('/', stream.Readable.from([Buffer.alloc(2048)]), {
          maxBodyLength: 1024,
          headers: {
            'Content-Type': 'application/octet-stream',
          },
          env: {
            Request: NoStreamRequest,
            Response: null,
            async fetch() {
              fetchCalled = true;
              return {
                headers: {},
                status: 200,
                statusText: 'OK',
                text: async () => 'ok',
              };
            },
          },
        }),
        (err) => {
          assert.strictEqual(err.code, 'ERR_NOT_SUPPORT');
          assert.strictEqual(
            err.message,
            'Stream request bodies are not supported by the current fetch implementation'
          );
          return true;
        }
      );

      assert.strictEqual(fetchCalled, false, 'fetch must not receive a forced ReadableStream body');
    });

    it('should reject a response whose Content-Length exceeds maxContentLength with ERR_BAD_RESPONSE', async () => {
      const payload = 'A'.repeat(8 * 1024);
      const server = await startHTTPServer(
        (req, res) => {
          res.setHeader('Content-Length', Buffer.byteLength(payload));
          res.end(payload);
        },
        { port: SERVER_PORT }
      );

      try {
        await assert.rejects(
          fetchAxios.get(`${LOCAL_SERVER_URL}/`, {
            maxContentLength: 1024,
          }),
          (err) => {
            assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
            assert.match(err.message, /maxContentLength size of 1024 exceeded/);
            return true;
          }
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should handle plain object response headers while enforcing maxContentLength', async () => {
      const { data, headers } = await fetchAxios.get('/', {
        maxContentLength: 10,
        env: {
          async fetch() {
            return {
              status: 200,
              statusText: 'OK',
              headers: {
                'content-length': '4',
                foo: 'bar',
              },
              body: new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([116, 101, 115, 116]));
                  controller.close();
                },
              }),
            };
          },
        },
      });

      assert.strictEqual(data, 'test');
      assert.strictEqual(headers.get('foo'), 'bar');
    });

    it('should reject a chunked response that exceeds maxContentLength during streaming', async () => {
      const server = await startHTTPServer(
        (req, res) => {
          // Omit content-length so the cheap pre-check cannot fire; force
          // the stream-based enforcement path.
          res.setHeader('Transfer-Encoding', 'chunked');
          const chunk = 'B'.repeat(1024);
          let sent = 0;
          const writeNext = () => {
            if (sent >= 8) {
              return res.end();
            }
            sent++;
            res.write(chunk, writeNext);
          };
          writeNext();
        },
        { port: SERVER_PORT }
      );

      try {
        await assert.rejects(
          fetchAxios.get(`${LOCAL_SERVER_URL}/`, {
            maxContentLength: 512,
          }),
          (err) => {
            assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
            assert.match(err.message, /maxContentLength size of 512 exceeded/);
            return true;
          }
        );
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should count received bytes when the declared Content-Length understates the body', async () => {
      await assert.rejects(
        fetchAxios.get('/', {
          maxContentLength: 16,
          env: {
            async fetch() {
              return new Response('X'.repeat(4096), {
                headers: { 'Content-Length': '4' },
              });
            },
          },
        }),
        (err) => {
          assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
          assert.match(err.message, /maxContentLength size of 16 exceeded/);
          return true;
        }
      );
    });

    it('should reject a data: URL whose decoded size exceeds maxContentLength (base64)', async () => {
      const payload = 'A'.repeat(4096);
      const dataUrl =
        'data:application/octet-stream;base64,' + Buffer.from(payload).toString('base64');

      // Use a dedicated instance without baseURL — combineURLs would otherwise
      // prepend baseURL to a data: URL and neutralise the pre-check.
      const bareAxios = axios.create({ adapter: 'fetch' });

      await assert.rejects(bareAxios.get(dataUrl, { maxContentLength: 16 }), (err) => {
        assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
        assert.match(err.message, /maxContentLength size of 16 exceeded/);
        return true;
      });
    });

    it('should reject percent-embedded base64 whose decoded size exceeds maxContentLength', async () => {
      const body = 'QQ' + '%41'.repeat(4000);
      const dataUrl = 'data:application/octet-stream;base64,' + body;
      const bareAxios = axios.create({ adapter: 'fetch' });

      await assert.rejects(bareAxios.get(dataUrl, { maxContentLength: 3000 }), (err) => {
        assert.strictEqual(err.code, AxiosError.ERR_BAD_RESPONSE);
        assert.match(err.message, /maxContentLength size of 3000 exceeded/);
        return true;
      });
    });

    it('should allow percent-encoded base64 padding at the decoded maxContentLength', async () => {
      const bareAxios = axios.create({ adapter: 'fetch' });
      const { data } = await bareAxios.get('data:text/plain;base64,TQ%3D%3D', {
        maxContentLength: 1,
      });

      assert.strictEqual(data, 'M');
    });

    it('should ignore a data: URL fragment when enforcing maxContentLength', async () => {
      const bareAxios = axios.create({ adapter: 'fetch' });
      const dataUrl = 'data:text/plain;base64,TQ==#' + 'x'.repeat(4096);
      const { data } = await bareAxios.get(dataUrl, { maxContentLength: 1 });

      assert.strictEqual(data, 'M');
    });

    it('should reject a data: URL whose body size exceeds maxContentLength (non-base64)', async () => {
      const dataUrl = 'data:text/plain,' + 'X'.repeat(4096);

      const bareAxios = axios.create({ adapter: 'fetch' });

      await assert.rejects(bareAxios.get(dataUrl, { maxContentLength: 16 }), (err) => {
        assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
        assert.match(err.message, /maxContentLength size of 16 exceeded/);
        return true;
      });
    });

    it('should reject a mixed-case data: URL scheme before it is fetched', async () => {
      let fetchCalled = false;
      const bareAxios = axios.create({ adapter: 'fetch' });

      await assert.rejects(
        bareAxios.get('DaTa:text/plain,' + 'X'.repeat(4096), {
          maxContentLength: 16,
          env: {
            async fetch() {
              fetchCalled = true;
              return {
                headers: {},
                status: 200,
                statusText: 'OK',
                text: async () => 'X'.repeat(4096),
              };
            },
          },
        }),
        (err) => {
          assert.strictEqual(err.code, 'ERR_BAD_RESPONSE');
          assert.match(err.message, /maxContentLength size of 16 exceeded/);
          return true;
        }
      );

      assert.strictEqual(fetchCalled, false, 'an oversized data: URL must not be fetched');
    });

    it('should allow a percent-encoded data: URL within decoded maxContentLength', async () => {
      const bareAxios = axios.create({ adapter: 'fetch' });
      const { data } = await bareAxios.get('data:text/plain,%E2%82%AC', {
        maxContentLength: 4,
      });

      assert.strictEqual(data, '€');
    });

    it('should allow a response at or below maxContentLength', async () => {
      const payload = 'ok';
      const server = await startHTTPServer(
        (req, res) => {
          res.end(payload);
        },
        { port: SERVER_PORT }
      );

      try {
        const { data } = await fetchAxios.get(`${LOCAL_SERVER_URL}/`, {
          maxContentLength: 1024,
        });
        assert.strictEqual(data, payload);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should allow a streamed outbound body at or below maxBodyLength', async () => {
      const payloadLength = 1024;
      let bytesReceived = 0;
      const server = await startHTTPServer(
        (req, res) => {
          req.on('data', (chunk) => {
            bytesReceived += chunk.length;
          });
          req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ received: bytesReceived }));
          });
        },
        { port: SERVER_PORT }
      );

      try {
        const { data } = await fetchAxios.post(
          `${LOCAL_SERVER_URL}/`,
          makeUploadStream(payloadLength),
          {
            maxBodyLength: 1024,
            headers: { 'Content-Type': 'application/octet-stream' },
          }
        );

        assert.strictEqual(data.received, payloadLength);
      } finally {
        await stopHTTPServer(server);
      }
    });

    it('should allow a body at or below maxBodyLength', async () => {
      const payload = 'hello';
      let received;
      const server = await startHTTPServer(
        (req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            received = Buffer.concat(chunks).toString();
            res.end('ok');
          });
        },
        { port: SERVER_PORT }
      );

      try {
        await fetchAxios.post(`${LOCAL_SERVER_URL}/`, payload, {
          maxBodyLength: 1024,
        });
        assert.strictEqual(received, payload);
      } finally {
        await stopHTTPServer(server);
      }
    });
  });

  describe('capability probe cleanup', () => {
    it('should cancel the ReadableStream created during the request stream probe', () => {
      // The fetch adapter factory probes for request-stream support by creating
      // a ReadableStream as a Request body.  Previously the stream was never
      // cancelled, leaving a dangling pull-algorithm promise (async resource leak
      // visible via `--detect-async-leaks` or Node.js async_hooks).
      //
      // Calling getFetch with a unique env triggers a fresh factory() execution
      // (including the probe).  We spy on ReadableStream.prototype.cancel to
      // verify it is invoked during the probe.

      const cancelSpy = vi.spyOn(ReadableStream.prototype, 'cancel');

      try {
        // Unique fetch function ensures cache miss → factory() re-runs the probe.
        const uniqueFetch = async () => new Response('ok');
        getFetch({ env: { fetch: uniqueFetch } });

        assert.ok(
          cancelSpy.mock.calls.length > 0,
          'ReadableStream.prototype.cancel should be called during the capability probe'
        );
      } finally {
        cancelSpy.mockRestore();
      }
    });
  });
});
