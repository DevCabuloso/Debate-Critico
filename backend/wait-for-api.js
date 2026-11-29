const http = require('node:http');

const deadline = Date.now() + 15000;

function waitForApi() {
  const request = http.get('http://127.0.0.1:3002/api/v1/health', (response) => {
    response.resume();
    if (response.statusCode >= 200 && response.statusCode < 300) return process.exit(0);
    retry();
  });

  request.setTimeout(500, () => request.destroy());
  request.on('error', retry);
}

function retry() {
  if (Date.now() >= deadline) {
    console.error('A API não ficou disponível em http://127.0.0.1:3002.');
    process.exit(1);
  }
  setTimeout(waitForApi, 250);
}

waitForApi();
