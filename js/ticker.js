// En un worker para que el navegador no frene el temporizador con la pestaña en segundo plano.
setInterval(() => postMessage(0), 15000);
