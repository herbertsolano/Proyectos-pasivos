// En un worker para que el navegador no frene el temporizador con la pestaña en segundo plano.
onmessage = ({ data }) => setInterval(() => postMessage(0), data);
