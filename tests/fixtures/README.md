# Test-only TLS identity

`tls-localhost-cert.pem` and `tls-localhost-key.pem` are public test fixtures for loopback HTTPS integration tests. The key is deliberately shipped with the test suite. **Never use this identity for a real gateway.**

The certificate names only `localhost` and `127.0.0.1`. Tests explicitly trust this certificate through their HTTPS client's `ca` option; they do not disable TLS verification or add anything to an operating-system trust store. The optional production gateway requires its own configured certificate and private key.
