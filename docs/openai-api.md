# Gateway · API compatible con OpenAI

La fase 5.2 incorpora una API de conversación sobre Ollama, ampliada posteriormente con llama.cpp y capacidades avanzadas. El gateway conserva el historial recibido durante la petición y usa `/api/chat` con los mensajes completos. La API anterior `POST /chat` continúa usando `/api/generate`. Ambas comparten la cola, la admisión de modelos y el control de recursos.

## Endpoints

| Método y ruta | Función |
|---|---|
| GET /health | Estado público del gateway. |
| GET /v1/models | Inventario de modelos locales permitidos por configuración y presupuesto estático. |
| GET /v1/models/:id | Información de un modelo instalado. |
| POST /v1/chat/completions | Conversación multivuelta, respuesta completa o streaming SSE. |
| POST /chat | Contrato legado. |
| POST /v1/embeddings | Embeddings de texto con modelos validados y dimensión nativa. |

Los alias fast, balanced, quality y auto se pueden usar como ID de modelo. Consultar [model-routing.md](model-routing.md) para la política de selección. La admisión comprueba residencia y memoria al ejecutar la conversación. La lista de modelos representa elegibilidad estática, que puede variar respecto a la admisión en tiempo real.

## Contrato de conversación

Campos admitidos: `model`, `messages`, `stream`, `stream_options.include_usage`, `temperature`, `top_p`, `stop`, `seed`, `max_completion_tokens` y `max_tokens`. Se acepta `n=1` y `store=false`. Los mensajes admiten contenido de texto en los roles system, user y assistant. El rol developer se traduce a system para Ollama. La fase 5.5 añade partes de imagen local, llamadas a herramientas y resultados históricos, response_format y think. Consultar [gateway-capabilities.md](gateway-capabilities.md). Los campos incompatibles devuelven 400 y las capacidades incompatibles con un modelo devuelven 422.

La respuesta incluye ID, modelo resuelto, fecha Unix, choices, finish_reason y contadores de uso cuando Ollama los comunica. El límite de salida se traduce a num_predict y puede incluir tokens de pensamiento. Las respuestas en streaming incluyen el rol inicial, fragmentos de contenido, razón de finalización, uso opcional y `[DONE]`. Si faltan los contadores nativos, usage es null.

El gateway utiliza el mismo HTTPS y token Bearer de la fase 4. No almacena conversaciones automáticamente. Los clientes deben enviar el historial en cada petición.

La configuración y los límites de embeddings están en [rag-index.md](rag-index.md). Los modelos `rag`, `rag-fast`, `rag-balanced`, `rag-quality` y `rag-auto` consultan la biblioteca configurada y validan los identificadores de las citas frente a los fragmentos recuperados. Esto no comprueba que la fuente respalde cada afirmación. Ver [rag-chat.md](rag-chat.md).

## Ejemplos

Con un gateway desplegado y su CA instalada en el cliente:

```bash
curl --cacert /path/to/ca.pem \
  -H "Authorization: Bearer ${AI_LAB_API_KEY}" \
  -H 'Content-Type: application/json' \
  https://AI_LAB_HOST:3000/v1/chat/completions \
  -d '{"model":"gemma4:e2b","messages":[{"role":"user","content":"Hola"}],"max_completion_tokens":64,"stream":true}'
```

JavaScript:

```js
import OpenAI from 'openai';
const client = new OpenAI({
  baseURL: 'https://AI_LAB_HOST:3000/v1',
  apiKey: process.env.AI_LAB_API_KEY,
});
const result = await client.chat.completions.create({
  model: 'gemma4:e2b',
  messages: [{ role: 'user', content: 'Hola' }],
  max_completion_tokens: 64,
});
console.log(result.choices[0].message.content);
```

Configurar la CA de confianza de Node y Python según el entorno del cliente.

## Validación reproducible

Con Node 26.15.1, ejecutar `npm ci`, `npm run typecheck` y `npm test`. La prueba del SDK Python se habilita con un intérprete que tenga el paquete oficial instalado.

```bash
python3 -m venv /tmp/ai-lab-openai-sdk
/tmp/ai-lab-openai-sdk/bin/pip install openai==3.75.0
OPENAI_TEST_PYTHON=/tmp/ai-lab-openai-sdk/bin/python npm test
```

Las pruebas usan servidores simulados en puertos loopback efímeros. Referencias de contrato: [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create), [Ollama Chat](https://docs.ollama.com/api/chat).


Cada respuesta incluye una cabecera `X-Request-Id` generada por el gateway para correlacionar errores y métricas en el journal. Ver [gateway-release.md](gateway-release.md).
