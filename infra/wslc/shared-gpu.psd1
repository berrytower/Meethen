@{
    AppImage = 'meethen/app:wslc'
    RuntimeImage = 'meethen/vllm:0.26.0'
    AsrModel = 'openai/whisper-large-v3'
    # Community AWQ quantization of Qwen3.5-4B; pinned, no remote code enabled.
    AgentModel = 'bumbuk/Qwen3.5-4B-AWQ-text-flat'
    AgentRevision = '3e8e7d1ce36a673c654579d707d9234613b6115e'
    AsrMemory = '0.34'
    AgentMemory = '0.38'
    AgentKVCacheBytes = 1073741824
    ContextLength = '16384'
}
