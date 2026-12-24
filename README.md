# AI Lab · Gateway 0.4

API local de inferencia con Node.js 26, TypeScript y Express. Sirve chat, streaming SSE, inventario de modelos y embeddings sobre Ollama. El gateway admite clientes OpenAI y mantiene el contrato de `/chat`.

## Primer arranque

Desde un checkout de desarrollo con nvm instalado, usa un puerto distinto del servicio systemd.

```bash
nvm install
nvm use
npm ci
npm run typecheck
npm test
HOST=127.0.0.1 PORT=3100 npm start
```

En otra terminal, ejecuta `curl -fsS http://127.0.0.1:3100/health`. La respuesta esperada es `{"status":"ok"}`. Esta comprobación solo verifica el proceso HTTP. Las pruebas usan servidores locales simulados. Para inferencia real necesitas Ollama con un modelo del [catálogo](src/config/modelCatalog.ts) instalado. Comprueba primero `ollama ps` y la memoria disponible en el equipo compartido.

## Dónde empezar

| Necesidad | Referencia |
|---|---|
| Entender una petición, configurar y probar cambios | [Guía de desarrollo](docs/development.md) |
| Integrar clientes | [OpenAI](docs/openai-api.md), [chat heredado](docs/BACKEND.md), [capacidades](docs/gateway-capabilities.md) |
| Elegir modelo o proveedor | [Routing](docs/model-routing.md), [llama.cpp](docs/llama-provider.md) |
| Publicar o consultar documentos | [Indexación](docs/rag-index.md), [RAG](docs/rag-chat.md) |
| Actualizar y recuperar el servicio | [Procedimiento de release](ansible/GATEWAY-RELEASE.md), [OpenWebUI y telemetría](docs/gateway-release.md) |
| Consultar decisiones y resultados | [Roadmap](docs/ROADMAP.md), [historial](docs/PROGRESS.md) |

## Estado de referencia

Producción ejecuta el release `6.2.1-fddd267` en un checkout independiente. Los perfiles Gemma 4 (E2B, E4B y 26B) usan 65 536 tokens de contexto y admiten hasta 64 herramientas por petición. La LAN accede al gateway por HTTPS con Bearer y a OpenWebUI. Ollama y Qdrant escuchan en loopback. OpenWebUI 0.14.3 conserva la CA y la conexión al gateway con el prefijo `lab`. La [guía de OpenWebUI](docs/gateway-release.md#openwebui) explica cómo añadir la conexión y comprobarla desde otro equipo de la LAN.

La [biblioteca RAG de AI Lab](docs/rag-chat.md) está activa con tres guías compartidas. En OpenWebUI, selecciona `lab.rag-fast` para consultar los documentos y ver las fuentes. Mantén `--rag-guides` en los próximos despliegues. El gestor llama.cpp sigue desactivado.

La versión 5.9 cambió el formato del índice RAG. Consulta la guía de indexación antes de activar una biblioteca anterior.
