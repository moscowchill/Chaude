/**
 * LLM Middleware
 * Transforms participant-based format to provider-specific formats
 */

import {
  LLMRequest,
  LLMCompletion,
  ParticipantMessage,
  ContentBlock,
  TextContent,
  ImageContent,
  ToolUseContent,
  ToolResultContent,
  LLMError,
  VendorConfig,
  ToolDefinition,
  ThinkingMode,
  Effort,
} from '../types.js'
import { DailyBudget } from './budget.js'
import { logger } from '../utils/logger.js'
import { llmErrorStatus, retryLLMWithRateLimit } from '../utils/retry.js'
import { matchesAny } from '../utils/validation.js'

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export interface LLMProvider {
  readonly name: string
  readonly supportedModes: ('prefill' | 'chat')[]
  complete(request: ProviderRequest): Promise<LLMCompletion>
  countInputTokens?(request: ProviderRequest): Promise<number>
  /** Calls a vendor's own endpoint, so its published list prices apply (Anthropic always does) */
  listPriced?: boolean
  /** Whether the model accepts an assistant prefill, which prefill mode is built on */
  supportsPrefill?(model: string): boolean
}

/** Content block for Anthropic API messages */
export interface AnthropicContentBlock {
  type: string
  text?: string
  source?: {
    type: 'base64' | 'url'
    data: string
    media_type: string
  }
  cache_control?: { type: string; ttl?: string }
  [key: string]: unknown  // Allow additional properties for different block types
}

/** Tool definition for Anthropic API */
export interface AnthropicToolDefinition {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export interface ProviderRequest {
  messages: ProviderMessage[]
  model: string
  temperature: number
  max_tokens: number
  top_p: number
  stop_sequences?: string[]
  tools?: AnthropicToolDefinition[]
  presence_penalty?: number
  frequency_penalty?: number
  /** Anthropic API thinking; unset uses the provider's per-model default */
  thinking?: ThinkingMode
  /** Anthropic output_config.effort; unset uses the model's default */
  effort?: Effort
  /** JSON schema the reply must match (Anthropic structured output), where the model supports it */
  outputSchema?: Record<string, unknown>
}

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | AnthropicContentBlock[]
}

export class LLMMiddleware {
  lastFailure?: { at: string; status?: number }
  private providers = new Map<string, LLMProvider>()
  private vendorConfigs: Record<string, VendorConfig> = {}

  constructor(readonly budget?: DailyBudget) {}

  /**
   * Register a provider
   * @param provider The provider instance
   * @param name Optional name override (defaults to provider.name). Use vendor name for correct routing.
   */
  registerProvider(provider: LLMProvider, name?: string): void {
    const registrationName = name || provider.name
    this.providers.set(registrationName, provider)
    logger.info({ provider: registrationName, type: provider.name }, 'Registered LLM provider')
  }

  /**
   * Set vendor configurations
   */
  setVendorConfigs(configs: Record<string, VendorConfig>): void {
    this.vendorConfigs = configs
  }

  /**
   * Complete a request with automatic provider selection
   */
  async complete(request: LLMRequest): Promise<LLMCompletion> {
    const provider = this.selectProvider(request.config.model)

    // Check if mode is supported
    if (!provider.supportedModes.includes(request.config.mode)) {
      throw new LLMError(
        `Provider ${provider.name} does not support ${request.config.mode} mode`
      )
    }
    // Current Claude models reject an assistant prefill; stripping it would leave
    // nothing of the conversation, so refuse with a clear message
    if (request.config.mode === 'prefill' && provider.supportsPrefill?.(request.config.model) === false) {
      throw new LLMError(`${request.config.model} does not accept an assistant prefill; use mode: chat`)
    }

    // Transform to provider format based on mode
    const providerRequest =
      request.config.mode === 'prefill'
        ? this.transformToPrefill(request, provider)
        : this.transformToChat(request, provider)

    return this.callProvider(provider, providerRequest)
  }

  /** Raw provider requests include tool continuations and background memory calls. */
  async completeRaw(request: ProviderRequest): Promise<LLMCompletion> {
    return this.callProvider(this.selectProvider(request.model), request)
  }

  private async callProvider(provider: LLMProvider, request: ProviderRequest): Promise<LLMCompletion> {
    try {
      return await retryLLMWithRateLimit(() => this.budget
        ? this.budget.complete(provider, request) : provider.complete(request), 3)
    } catch (error) {
      this.lastFailure = { at: new Date().toISOString(), status: llmErrorStatus(error) }
      throw error
    }
  }

  private selectProvider(modelName: string): LLMProvider {
    // Check vendor configs for model match
    // Each vendor is now registered with its own name
    for (const [vendorName, config] of Object.entries(this.vendorConfigs)) {
      if (matchesAny(modelName, config.provides)) {
        const provider = this.providers.get(vendorName)
        if (provider) {
          logger.debug({ modelName, vendorName }, 'Selected provider for model')
          return provider
        }
        // Provider not registered for this vendor - continue looking
        logger.debug({ modelName, vendorName }, 'Vendor matches but provider not registered')
      }
    }

    throw new LLMError(`No provider found for model: ${modelName}`)
  }

  private transformToPrefill(request: LLMRequest, _provider: LLMProvider): ProviderRequest {
    // Build conversation, splitting messages with images into user turns
    const messages: ProviderMessage[] = []
    // Bot's participant name in LLM context is always config.botName
    // (context builder normalizes bot's Discord messages to use this name)
    const botName = request.config.botName
    const delimiter = request.config.messageDelimiter || ''  // e.g., '</s>' for base models (removes newlines)
    const turnEndToken = request.config.turnEndToken || ''  // e.g., '<eot>' for Gemini (preserves newlines)
    // If using delimiter (base model), don't add newlines - delimiter provides separation
    // If using turnEndToken, keep newlines - token is just appended to content
    const joiner = delimiter ? '' : '\n'
    let lastNonEmptyParticipant: string | null = null
    
    // Check if prompt caching is enabled (default: true)
    const promptCachingEnabled = request.config.prompt_caching !== false
    
    // Track conversation lines for current section
    let currentConversation: Array<{ text: string }> = []
    
    // Track cache marker GLOBALLY across all flushes (not reset on image flush)
    // Everything BEFORE we see the marker gets cache_control
    // Everything AFTER (including the section containing it) does NOT
    let passedCacheMarker = false
    
    // Add system prompt if present (with cache_control for prompt caching if enabled)
    if (request.system_prompt) {
      const systemContent: AnthropicContentBlock = {
        type: 'text',
        text: request.system_prompt,
      }
      if (promptCachingEnabled) {
        systemContent.cache_control = { type: 'ephemeral', ttl: '1h' }
      }
      messages.push({
        role: 'system',
        content: [systemContent],
      })
    }

    // Add context prefix as first cached assistant message (for simulacrum seeding)
    if (request.context_prefix) {
      // Need a user message first (Anthropic requires user->assistant alternation)
      messages.push({
        role: 'user',
        content: '[conversation begins]',
      })
      const prefixContent: AnthropicContentBlock = {
        type: 'text',
        text: request.context_prefix,
      }
      if (promptCachingEnabled) {
        prefixContent.cache_control = { type: 'ephemeral', ttl: '1h' }
      }
      messages.push({
        role: 'assistant',
        content: [prefixContent],
      })
    }
    
    for (let i = 0; i < request.messages.length; i++) {
      const msg = request.messages[i]!
      const isLastMessage = i === request.messages.length - 1
      const formatted = this.formatContentForPrefill(msg.content, msg.participant)
      const hasImages = formatted.images.length > 0
      const isEmpty = !formatted.text.trim() && !hasImages
      const hasCacheMarker = !!msg.cacheControl
      
      // Don't insert tools yet - we'll add them near the end
      
      // If message has images, flush current conversation and add as user message
      if (hasImages && !isEmpty) {
        // Flush current assistant conversation (NO cache_control here - only at cache marker)
        if (currentConversation.length > 0) {
          const content = currentConversation.map(e => e.text).join(joiner)
          messages.push({
            role: 'assistant',
            content: content,
          })
          currentConversation = []
        }
        
        // Add message with image as user turn
        const userContent: AnthropicContentBlock[] = []
        if (formatted.text) {
          userContent.push({type: 'text', text: `${msg.participant}: ${formatted.text}`})
        }
        userContent.push(...formatted.images)
        
        messages.push({
          role: 'user',
          content: userContent,
        })
        
        lastNonEmptyParticipant = msg.participant
        continue
      }
      
      // Skip empty messages (except last)
      if (isEmpty && !isLastMessage) {
        continue
      }
      
      // Check if this message has the cache marker - switch to uncached mode AFTER this
      if (hasCacheMarker && !passedCacheMarker) {
        // Flush everything before this message WITH cache_control (if caching enabled)
        if (currentConversation.length > 0) {
          const content = currentConversation.map(e => e.text).join(joiner)
          const contentBlock: AnthropicContentBlock = { type: 'text', text: content }
          if (promptCachingEnabled) {
            contentBlock.cache_control = { type: 'ephemeral', ttl: '1h' }
          }
          messages.push({
            role: 'assistant',
            content: [contentBlock],
          })
          currentConversation = []
        } else if (promptCachingEnabled) {
          // BUG FIX: If currentConversation is empty (e.g., images caused early flush),
          // we need to retroactively add cache_control to the most recent assistant message.
          // Otherwise the large text block flushed for images won't be cached!
          for (let j = messages.length - 1; j >= 0; j--) {
            const prevMsg = messages[j]
            if (!prevMsg) continue
            if (prevMsg.role === 'assistant') {
              const content = prevMsg.content
              if (typeof content === 'string') {
                // Convert string content to array with cache_control
                prevMsg.content = [{
                  type: 'text',
                  text: content,
                  cache_control: { type: 'ephemeral', ttl: '1h' }
                }]
                logger.debug({ 
                  messageIndex: j, 
                  contentLength: content.length 
                }, 'Added cache_control to previous assistant message (image-induced flush recovery)')
              } else if (Array.isArray(content)) {
                // Find the last text block and add cache_control
                for (let k = content.length - 1; k >= 0; k--) {
                  const contentBlock = content[k]
                  if (contentBlock && contentBlock.type === 'text' && !contentBlock.cache_control) {
                    contentBlock.cache_control = { type: 'ephemeral', ttl: '1h' }
                    logger.debug({
                      messageIndex: j,
                      blockIndex: k
                    }, 'Added cache_control to previous assistant content block (image-induced flush recovery)')
                    break
                  }
                }
              }
              break
            }
          }
        }
        passedCacheMarker = true
        logger.debug({ messageIndex: i, totalMessages: request.messages.length }, 'Cache marker found - switching to uncached mode')
      }
      
      // Check bot continuation logic
      // Bot's participant name in LLM context is always botName (context builder normalizes it)
      const isBotMessage = msg.participant === botName
      const hasToolResult = msg.content.some(c => c.type === 'tool_result')
      
      // Continuation mode: if the last message in the context is from the bot,
      // we should NOT add a new "\nBotName:" suffix. This is required for "m continue"
      // where we want to continue the previous bot message mid-sentence.
      //
      // Historically this used lastNonEmptyParticipant, but that can be thrown off by
      // empty/filtered messages. Using the immediately previous message is more robust.
      const prevMsg = i > 0 ? request.messages[i - 1] : undefined
      const prevIsBotMessage = !!prevMsg && prevMsg.participant === botName
      const prevHasToolResult = !!prevMsg && prevMsg.content.some(c => c.type === 'tool_result')
      const isContinuation =
        isBotMessage && !hasToolResult && (
          lastNonEmptyParticipant === botName ||
          (prevIsBotMessage && !prevHasToolResult)
        )
      
      if (isContinuation && isLastMessage) {
        // Bot continuation - don't add prefix, just complete from where we are
        continue
      } else if (isLastMessage && isEmpty) {
        // Completion target - optionally start with thinking tag
        // Note: No delimiter here - we want the model to generate the message
        if (request.config.prefill_thinking) {
          currentConversation.push({ text: `${msg.participant}: <thinking>` })
        } else {
          currentConversation.push({ text: `${msg.participant}:` })
        }
      } else if (formatted.text) {
        // Regular message - append delimiter/turnEndToken if configured
        // delimiter: for base models (e.g., '</s>') - removes newlines between messages
        // turnEndToken: for models like Gemini (e.g., '<eot>') - preserves newlines
        const suffix = delimiter || turnEndToken
        currentConversation.push({ text: `${msg.participant}: ${formatted.text}${suffix}` })
        if (!hasToolResult) {
          lastNonEmptyParticipant = msg.participant
        }
      }
    }
    
    // Flush any remaining conversation, insert tools near end
    // Note: By this point, we've already passed the cache marker (if any),
    // so all remaining content is uncached
    
    // Add tools if we have them - regardless of conversation length
    const hasTools = request.tools && request.tools.length > 0
    
    if (currentConversation.length > 0) {
      if (hasTools && currentConversation.length > 10) {
        // Long remaining buffer - insert tools ~10 messages from the end
        const splitPoint = currentConversation.length - 10
        const beforeTools = currentConversation.slice(0, splitPoint)
        const afterTools = currentConversation.slice(splitPoint)
        
        // Add content before tools (no cache_control - we're past the marker)
        if (beforeTools.length > 0) {
          messages.push({
            role: 'assistant',
            content: beforeTools.map(e => e.text).join(joiner),
          })
        }
        
        // Add tools
        messages.push({
          role: 'user',
          content: this.formatToolsForPrefill(request.tools ?? []),
        })
        
        // Add content after tools
        if (afterTools.length > 0) {
          messages.push({
            role: 'assistant',
            content: afterTools.map(e => e.text).join(joiner),
          })
        }
      } else if (hasTools) {
        // Short remaining buffer but we have tools - add tools first, then conversation
        messages.push({
          role: 'user',
          content: this.formatToolsForPrefill(request.tools ?? []),
        })
        messages.push({
          role: 'assistant',
          content: currentConversation.map(e => e.text).join(joiner),
        })
      } else {
        // No tools - just add conversation
        messages.push({
          role: 'assistant',
          content: currentConversation.map(e => e.text).join(joiner),
        })
      }
    } else if (hasTools) {
      // No remaining conversation but we have tools - still need to add them
      messages.push({
        role: 'user',
        content: this.formatToolsForPrefill(request.tools ?? []),
      })
    }

    // Anthropic API rejects assistant prefill ending with trailing whitespace
    // Trim the final assistant message if it exists
    const lastMessage = messages[messages.length - 1]
    if (lastMessage?.role === 'assistant' && typeof lastMessage.content === 'string') {
      lastMessage.content = lastMessage.content.trimEnd()
    }

    return {
      messages,
      model: request.config.model,
      temperature: request.config.temperature,
      max_tokens: request.config.max_tokens,
      top_p: request.config.top_p,
      stop_sequences: request.stop_sequences,
      tools: undefined,  // Don't use native tool use in prefill mode
      presence_penalty: request.config.presence_penalty,
      frequency_penalty: request.config.frequency_penalty,
    }
  }

  /**
   * Build chat-mode provider messages (system + conversation) for a request.
   * Used by the agent loop to construct native tool continuations that share the exact
   * same (cached) prefix as the initial call - rebuilding the conversation by hand there
   * would drop cache_control blocks and produce a different byte prefix.
   */
  buildChatMessages(request: LLMRequest): ProviderMessage[] {
    const messages = this.transformToChat(request).messages
    // Match what the first call sent: for a model without assistant prefill the provider
    // dropped trailing assistant turns, and the continuation appends to that same prefix
    if (this.selectProvider(request.config.model).supportsPrefill?.(request.config.model) === false) {
      while (messages.length > 0 && messages[messages.length - 1]?.role === 'assistant') messages.pop()
    }
    return messages
  }

  private transformToChat(request: LLMRequest, _provider?: LLMProvider): ProviderRequest {
    const messages: ProviderMessage[] = []
    const botName = request.config.botName
    // Use Discord username for message matching (identifies bot's own messages accurately)
    const botDiscordUsername = request.config.botDiscordUsername
    const usePersonaPrompt = request.config.chatPersonaPrompt
    const usePersonaPrefill = request.config.chatPersonaPrefill
    const botAsAssistant = request.config.chatBotAsAssistant !== false  // Default true
    // Prompt caching (default: true) - mirror prefill mode's cache_control handling
    const promptCachingEnabled = request.config.prompt_caching !== false

    // Add system prompt. With caching enabled, emit as a content block with cache_control
    // on the LAST system block - this also caches tool definitions, which the API renders
    // before system. Without caching, keep the plain-string form for OpenAI-compatible servers.
    if (request.system_prompt) {
      if (promptCachingEnabled && !usePersonaPrompt) {
        messages.push({
          role: 'system',
          content: [{
            type: 'text',
            text: request.system_prompt,
            cache_control: { type: 'ephemeral', ttl: '1h' },
          }],
        })
      } else {
        messages.push({
          role: 'system',
          content: request.system_prompt,
        })
      }
    }

    // Add persona instruction if configured
    if (usePersonaPrompt) {
      const personaText = `Respond to the chat, where your username is shown as ${botName}. Only respond with the content of your message, without including your username.`
      if (promptCachingEnabled) {
        messages.push({
          role: 'system',
          content: [{
            type: 'text',
            text: personaText,
            cache_control: { type: 'ephemeral', ttl: '1h' },
          }],
        })
      } else {
        messages.push({
          role: 'system',
          content: personaText,
        })
      }
    }

    // Match by Discord username if available, otherwise fall back to inner name
    const isBotMessage = (msg: ParticipantMessage) => botAsAssistant && (botDiscordUsername
      ? msg.participant === botDiscordUsername
      : msg.participant === botName)
    const dayLines = this.dayLines(request.messages, isBotMessage)

    // Group consecutive non-bot messages
    let buffer: ParticipantMessage[] = []

    for (const msg of request.messages) {
      const isBot = isBotMessage(msg)

      if (isBot) {
        // Flush buffer
        if (buffer.length > 0) {
          const userMsg = this.mergeToUserMessage(buffer, promptCachingEnabled, dayLines)
          if (this.hasContent(userMsg)) {
            messages.push(userMsg)
          }
          buffer = []
        }
        // Add bot message as assistant (skip if empty - API doesn't allow empty assistant messages)
        const text = this.extractText(msg.content)
        if (text.trim()) {
          // If this message carries the cache marker, everything up to and including it is
          // the stable prefix - emit as a content block with cache_control
          if (promptCachingEnabled && msg.cacheControl) {
            messages.push({
              role: 'assistant',
              content: [{ type: 'text', text, cache_control: { type: 'ephemeral', ttl: '1h' } }],
            })
          } else {
            messages.push({
              role: 'assistant',
              content: text,
            })
          }
        }
      } else {
        // Add to buffer (including bot messages if botAsAssistant is false)
        buffer.push(msg)
      }
    }

    // Flush remaining buffer (this is the last user message)
    if (buffer.length > 0) {
      const userMsg = this.mergeToUserMessage(buffer, promptCachingEnabled, dayLines)
      if (this.hasContent(userMsg)) {
        // Add persona prefill ending if configured (adds "botname:" to prompt completion)
        if (usePersonaPrefill) {
          if (typeof userMsg.content === 'string') {
            userMsg.content = `${userMsg.content}:\n${botName}:`
          } else if (Array.isArray(userMsg.content)) {
            // Find last text block and append
            const lastTextIdx = userMsg.content.map((c: AnthropicContentBlock) => c.type).lastIndexOf('text')
            if (lastTextIdx >= 0) {
              const block = userMsg.content[lastTextIdx] as AnthropicContentBlock
              if (block.cache_control) {
                // Don't mutate a cached block (would invalidate the prefix every turn)
                userMsg.content.push({ type: 'text', text: `:\n${botName}:` })
              } else if (block.text !== undefined) {
                block.text += `:\n${botName}:`
              }
            } else {
              userMsg.content.push({ type: 'text', text: `:\n${botName}:` })
            }
          }
        }
        messages.push(userMsg)
      }
    }

    return {
      messages,
      model: request.config.model,
      temperature: request.config.temperature,
      max_tokens: request.config.max_tokens,
      top_p: request.config.top_p,
      tools: this.formatToolsForApi(request.tools),
      presence_penalty: request.config.presence_penalty,
      frequency_penalty: request.config.frequency_penalty,
      thinking: request.config.thinking,
      effort: request.config.effort,
    }
  }

  /**
   * Format tools for Anthropic API
   * Converts inputSchema to input_schema and removes internal fields
   */
  private formatToolsForApi(tools?: ToolDefinition[]): AnthropicToolDefinition[] | undefined {
    if (!tools || tools.length === 0) return undefined

    return tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema as Record<string, unknown> || { type: 'object', properties: {} },
    }))
  }

  /** Check if a provider message has non-empty content (Anthropic rejects empty user messages) */
  private hasContent(msg: ProviderMessage): boolean {
    if (typeof msg.content === 'string') return msg.content.trim().length > 0
    if (Array.isArray(msg.content)) return msg.content.length > 0
    return false
  }

  /**
   * Date lines as Discord shows them: "[Wednesday 7 October 2026]" before the first
   * message with text of each UTC day on the user side. Without them a merged backlog reads as one
   * live conversation, and the model answers posts that are days old. Bot turns get none,
   * so the model never learns to write them, and they don't advance the day: the next
   * user message on a new day still gets its line.
   */
  private dayLines(
    messages: ParticipantMessage[],
    isBot: (msg: ParticipantMessage) => boolean
  ): Map<ParticipantMessage, string> {
    const lines = new Map<ParticipantMessage, string>()
    let lastDay: string | undefined
    for (const msg of messages) {
      // Only messages with text carry a line: an image-only message renders no line of
      // its own, and a bot turn after it would drop a line waiting for the next text
      if (isBot(msg) || !msg.timestamp || !this.extractText(msg.content)) continue
      const d = new Date(msg.timestamp)
      if (Number.isNaN(d.getTime())) continue
      const day = `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`
      if (day !== lastDay) lines.set(msg, `[${day}]`)
      lastDay = day
    }
    return lines
  }

  private mergeToUserMessage(
    messages: ParticipantMessage[],
    promptCachingEnabled = false,
    dayLines?: Map<ParticipantMessage, string>
  ): ProviderMessage {
    // Text parts up to and including the cache-marked message form the stable
    // cached prefix; parts after it (and all images) stay uncached so image
    // rotation and new messages don't invalidate the prefix.
    const cachedParts: string[] = []
    const uncachedParts: string[] = []
    const images: ImageContent[] = []
    let passedMarker = false
    const hasMarker = promptCachingEnabled && messages.some(m => !!m.cacheControl)

    for (const msg of messages) {
      const text = this.extractText(msg.content)
      if (text) {
        const target = hasMarker && !passedMarker ? cachedParts : uncachedParts
        const dayLine = dayLines?.get(msg)
        if (dayLine) target.push(dayLine)
        target.push(`${msg.participant}: ${text}`)
      }
      if (hasMarker && msg.cacheControl) {
        passedMarker = true
      }
      // Collect images
      for (const block of msg.content) {
        if (block.type === 'image') {
          images.push(block as ImageContent)
        }
      }
    }

    // If there's a cache marker or images, return content as array of blocks
    if ((hasMarker && cachedParts.length > 0) || images.length > 0) {
      const content: AnthropicContentBlock[] = []
      if (hasMarker && cachedParts.length > 0) {
        content.push({
          type: 'text',
          text: cachedParts.join('\n'),
          cache_control: { type: 'ephemeral', ttl: '1h' },
        })
        if (uncachedParts.length > 0) {
          content.push({ type: 'text', text: uncachedParts.join('\n') })
        }
      } else {
        const allParts = [...cachedParts, ...uncachedParts]
        if (allParts.length > 0) {
          content.push({ type: 'text', text: allParts.join('\n') })
        }
      }
      // Add images, stripping tokenEstimate (Anthropic API doesn't allow extra fields)
      for (const img of images) {
        const { tokenEstimate: _tokenEstimate, ...cleanImage } = img as ImageContent & { tokenEstimate?: number }
        content.push(cleanImage as AnthropicContentBlock)
      }
      return {
        role: 'user',
        content,
      }
    }

    // No marker or images - return simple string content
    return {
      role: 'user',
      content: [...cachedParts, ...uncachedParts].join('\n'),
    }
  }

  private formatContentForPrefill(content: ContentBlock[], participant: string): {text: string, images: AnthropicContentBlock[]} {
    const parts: string[] = []
    const images: AnthropicContentBlock[] = []

    for (const block of content) {
      if (block.type === 'text') {
        parts.push((block as TextContent).text)
      } else if (block.type === 'image') {
        // Images are handled separately - will be added as content blocks in Anthropic format
        // Strip tokenEstimate (Anthropic API doesn't allow extra fields)
        const imageBlock = block as ImageContent & { tokenEstimate?: number }
        const { tokenEstimate: _tokenEstimate, ...cleanImage } = imageBlock
        images.push(cleanImage as AnthropicContentBlock)
      } else if (block.type === 'tool_use') {
        const toolUse = block as ToolUseContent
        // Format as: Name>[toolname]: {json}
        parts.push(`${participant}>[${toolUse.name}]: ${JSON.stringify(toolUse.input)}`)
      } else if (block.type === 'tool_result') {
        const toolResult = block as ToolResultContent
        const resultText = typeof toolResult.content === 'string'
          ? toolResult.content
          : JSON.stringify(toolResult.content)
        // Format as: Name<[toolname]: result
        // Extract tool name from ID or use generic
        parts.push(`${participant}<[tool_result]: ${resultText}`)
      }
    }

    return {text: parts.join('\n'), images}
  }

  private extractText(content: ContentBlock[]): string {
    return content
      .filter((c) => c.type === 'text')
      .map((c) => (c as TextContent).text)
      .join('\n')
  }

  // Anthropic-style XML tag constants (assembled to avoid triggering stop sequences)
  private static readonly FUNCTIONS_OPEN = '<' + 'functions>'
  private static readonly FUNCTIONS_CLOSE = '</' + 'functions>'
  private static readonly FUNCTION_OPEN = '<' + 'function>'
  private static readonly FUNCTION_CLOSE = '</' + 'function>'

  // Tool call format constants (plain format - model prefers this)
  private static readonly INVOKE_OPEN_EX = '<' + 'invoke name="'
  private static readonly INVOKE_CLOSE_EX = '</' + 'invoke>'
  private static readonly PARAM_OPEN_EX = '<' + 'parameter name="'
  private static readonly PARAM_CLOSE_EX = '</' + 'parameter>'
  private static readonly FUNC_CALLS_OPEN_EX = '<' + 'function_calls>'
  private static readonly FUNC_CALLS_CLOSE_EX = '</' + 'function_calls>'

  private formatToolsForPrefill(tools: ToolDefinition[]): string {
    // Format each tool as JSON inside <function> tags (Anthropic's actual format)
    const formatted = tools.map((tool) => {
      const toolDef = {
        description: tool.description,
        name: tool.name,
        parameters: tool.inputSchema || { type: 'object', properties: {} }
      }
      return `${LLMMiddleware.FUNCTION_OPEN}${JSON.stringify(toolDef)}${LLMMiddleware.FUNCTION_CLOSE}`
    })

    // Build instruction with example
    const instruction = `
When making function calls using tools that accept array or object parameters ensure those are structured using JSON. For example:
${LLMMiddleware.FUNC_CALLS_OPEN_EX}
${LLMMiddleware.INVOKE_OPEN_EX}example_complex_tool">
${LLMMiddleware.PARAM_OPEN_EX}parameter">[{"color": "orange", "options": {"key": true}}]${LLMMiddleware.PARAM_CLOSE_EX}
${LLMMiddleware.INVOKE_CLOSE_EX}
${LLMMiddleware.FUNC_CALLS_CLOSE_EX}`

    return `${LLMMiddleware.FUNCTIONS_OPEN}
${formatted.join('\n')}
${LLMMiddleware.FUNCTIONS_CLOSE}
${instruction}`
  }
  
}

