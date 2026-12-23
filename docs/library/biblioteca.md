# Consultar la biblioteca de AI Lab

Para consultar documentos desde OpenWebUI, selecciona lab.rag-fast y escribe una pregunta concreta. Usa un chat de texto con Builtin Tools desactivado en ese perfil. El chat documental no acepta imágenes ni herramientas.

Las referencias numeradas identifican los fragmentos utilizados. Al final de la respuesta, la sección Sources indica el archivo y las líneas. Comprueba el pasaje antes de confiar en una afirmación. Si falta evidencia, el gateway muestra un aviso de información insuficiente.

El modelo de embeddings de la biblioteca inicial es EmbeddingGemma 300M. Cada vector tiene 768 dimensiones. Qdrant recupera fragmentos por similitud.
