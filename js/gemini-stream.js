export async function readGeminiEventStream(response, onChunk) {
    if (!response.body?.getReader) {
        throw new Error('The browser could not read the streamed AI response.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines = [];

    const dispatchEvent = () => {
        if (!dataLines.length) return;
        const payload = dataLines.join('\n');
        dataLines = [];
        if (!payload || payload === '[DONE]') return;

        let eventData;
        try {
            eventData = JSON.parse(payload);
        } catch {
            throw new Error('Msofi AI returned an invalid streamed response event.');
        }
        if (eventData.error?.message || eventData.error) {
            throw new Error(eventData.error?.message || String(eventData.error));
        }

        const text = (eventData.candidates || [])
            .flatMap((candidate) => candidate.content?.parts || [])
            .filter((part) => typeof part.text === 'string' && part.text.length > 0)
            .map((part) => part.text)
            .join('');
        if (text) onChunk(text);
    };

    const processLine = (line) => {
        if (!line) {
            dispatchEvent();
            return;
        }
        if (line.startsWith(':')) return;

        const separator = line.indexOf(':');
        const field = separator < 0 ? line : line.slice(0, separator);
        if (field !== 'data') return;
        let value = separator < 0 ? '' : line.slice(separator + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        dataLines.push(value);
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            lines.forEach(processLine);
            if (done) break;
        }
        if (buffer) processLine(buffer);
        dispatchEvent();
    } finally {
        reader.releaseLock();
    }
}
