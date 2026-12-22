# Third-party notices

Meethen's [MIT license](LICENSE) applies to its original code. The following materials retain their own copyright, license and attribution.

| Material | Source and terms | Use |
| --- | --- | --- |
| IBM Plex Sans Latin, weights 400, 500 and 600 | [IBM Plex](https://github.com/IBM/plex/blob/master/LICENSE.txt) · [SIL Open Font License 1.1](apps/web/public/fonts/ibm-plex-sans-LICENSE.txt) | Three local WOFF2 files. Embedded notices identify IBM Corp., version 3.201. |
| vLLM | [Upstream change](https://github.com/vllm-project/vllm/commit/ad5d29db702ce5bce78d9d3b2da1a76eab72e9c2) · [Apache License 2.0](infra/vllm/LICENSE.vllm) | The optional [shared inference image](infra/vllm/Dockerfile.runtime) applies a [modified runtime backport](infra/vllm/qwen-text-v0.26.patch) for Qwen text model registration and configuration. |

Python and JavaScript packages are resolved through [uv](uv.lock) and [pnpm](apps/web/pnpm-lock.yaml). Their license files apply to those packages. Check the relevant dependency notices when redistributing a build or container. Speech and language model weights are obtained separately and may have their own access and usage terms.
