import reserved from './reserved-ports.json' with { type: 'json' }

export function checkTestPort(port) {
  if (reserved.includes(port)) throw new Error('Port ' + port + ' is reserved. Use a disposable test server.')
}

export function checkTestURL(address) {
  checkTestPort(Number(new URL(address).port))
}
