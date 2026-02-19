/**
 * AI API 代理 + 日志系统 v6.0
 * 新增：R2 图片存储支持
 */

const UPSTREAM_API = typeof UPSTREAM !== 'undefined' ? UPSTREAM : (typeof env !== 'undefined' && env.UPSTREAM) || 'https://api.openai.com';
const ADMIN_PATH = '/admin';
const DEFAULT_RATE_LIMIT = 60;

// ============ 图片处理 ============
async function uploadImageToR2(imageUrl, env, sessionId) {
    if (!env.IMAGES) {
        return { url: null, error: 'R2 not configured' };
    }
    
    try {
        // 下载图片
        const response = await fetch(imageUrl, { 
            headers: { 
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'image/*'
            },
            signal: AbortSignal.timeout(8000)
        });
        
        if (!response.ok) {
            return { url: null, error: `HTTP ${response.status}` };
        }
        
        // 获取图片类型
        const contentType = response.headers.get('content-type') || 'image/png';
        let extension = 'png';
        if (contentType.includes('jpeg') || contentType.includes('jpg')) {
            extension = 'jpg';
        } else if (contentType.includes('gif')) {
            extension = 'gif';
        } else if (contentType.includes('webp')) {
            extension = 'webp';
        }
        
        const imageBuffer = new Uint8Array(await response.arrayBuffer());
        
        // 限制大小 (5MB)
        if (imageBuffer.length === 0 || imageBuffer.length > 5 * 1024 * 1024) {
            return { url: null, error: 'Image size invalid' };
        }
        
        // 生成文件名
        const timestamp = Date.now();
        const randomStr = Math.random().toString(36).substring(2, 8);
        const filename = `${sessionId}/${timestamp}_${randomStr}.${extension}`;
        
        // 上传到 R2
        await env.IMAGES.put(filename, imageBuffer, {
            httpMetadata: {
                contentType: contentType
            }
        });
        
        // 返回图片 URL（使用配置的站点域名）
        const siteUrl = env.SITE_URL || 'https://your-worker.your-subdomain.workers.dev';
        return { 
            url: `${siteUrl}/images/${filename}`,
            filename 
        };
    } catch (e) {
        return { url: null, error: e.message };
    }
}

async function processAndUploadImage(imageData, env, sessionId) {
    if (!env.IMAGES) {
        return { url: null, error: 'R2 not configured' };
    }
    
    try {
        let imageBuffer;
        let extension = 'png';
        
        // 处理 base64 图片
        if (imageData.startsWith('data:')) {
            const matches = imageData.match(/^data:image\/(\w+);base64,(.+)$/);
            if (matches) {
                extension = matches[1] === 'jpeg' ? 'jpg' : matches[1];
                const base64 = matches[2];
                imageBuffer = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
            }
        } 
        // 处理 URL 图片（下载）
        else if (imageData.startsWith('http')) {
            const response = await fetch(imageData, { 
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(10000)
            });
            if (!response.ok) {
                return { url: null, error: 'Failed to fetch image' };
            }
            
            const contentType = response.headers.get('content-type') || 'image/png';
            if (contentType.includes('jpeg') || contentType.includes('jpg')) {
                extension = 'jpg';
            } else if (contentType.includes('gif')) {
                extension = 'gif';
            } else if (contentType.includes('webp')) {
                extension = 'webp';
            }
            
            imageBuffer = new Uint8Array(await response.arrayBuffer());
        }
        
        if (!imageBuffer || imageBuffer.length === 0) {
            return { url: null, error: 'Empty image' };
        }
        
        // 限制图片大小 (5MB)
        if (imageBuffer.length > 5 * 1024 * 1024) {
            return { url: null, error: 'Image too large' };
        }
        
        // 生成文件名
        const timestamp = Date.now();
        const randomStr = Math.random().toString(36).substring(2, 8);
        const filename = `${sessionId || 'img'}/${timestamp}_${randomStr}.${extension}`;
        
        // 上传到 R2
        await env.IMAGES.put(filename, imageBuffer, {
            httpMetadata: {
                contentType: `image/${extension === 'jpg' ? 'jpeg' : extension}`
            }
        });
        
        // 返回图片访问 URL（使用配置的站点域名）
        const siteUrl = env.SITE_URL || 'https://your-worker.your-subdomain.workers.dev';
        const imageUrl = `${siteUrl}/images/${filename}`;
        
        return { url: imageUrl, filename };
    } catch (e) {
        console.error('Image upload error:', e);
        return { url: null, error: e.message };
    }
}

// 安全性检测：检测可疑响应
function isSuspiciousResponse(text, contentType) {
    // 检测 HTML 响应（Cloudflare 挑战等）
    if (contentType?.includes('text/html')) return true;
    if (text?.includes('<!DOCTYPE html>')) return true;
    if (text?.includes('Just a moment...')) return true;
    if (text?.includes('cf-challenge')) return true;
    if (text?.includes('__cf_chl_opt')) return true;
    return false;
}

// 检测敏感路径扫描
function isSensitivePath(path) {
    const sensitivePatterns = [
        '/.git', '/.env', '/.aws', '/.s3cfg', '/config', '/backup',
        '/wp-admin', '/wp-login', '/phpmyadmin', '/admin.php',
        '/.htaccess', '/.htpasswd', '/server-status',
        '/actuator', '/swagger', '/api-docs', '/debug'
    ];
    return sensitivePatterns.some(p => path.toLowerCase().includes(p.toLowerCase()));
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname;

        // CORS 预检
        if (request.method === 'OPTIONS') return corsResponse();

        // 图片访问路由（从 R2 读取）
        if (path.startsWith('/images/')) {
            return handleImage(request, env, path);
        }

        // 管理面板路由
        if (path.startsWith(ADMIN_PATH)) {
            return handleAdmin(request, env, path);
        }

        // 根路径显示落地页
        if (path === '/') {
            return new Response(getLandingPage(), {
                headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
        }

        // API 代理
        return handleProxy(request, env, ctx, path);
    }
};

// ============ 图片访问处理 ============
async function handleImage(request, env, path) {
    // 检查 R2 是否配置
    if (!env.IMAGES) {
        return new Response('R2 not configured', { status: 503 });
    }
    
    // 提取文件路径
    const imagePath = path.replace('/images/', '');
    
    if (!imagePath || imagePath.includes('..')) {
        return new Response('Invalid path', { status: 400 });
    }
    
    try {
        const object = await env.IMAGES.get(imagePath);
        
        if (!object) {
            return new Response('Image not found', { status: 404 });
        }
        
        const headers = new Headers();
        headers.set('Content-Type', object.httpMetadata?.contentType || 'image/png');
        headers.set('Cache-Control', 'public, max-age=31536000'); // 缓存一年
        headers.set('Access-Control-Allow-Origin', '*');
        
        return new Response(object.body, { headers });
    } catch (e) {
        return new Response('Error: ' + e.message, { status: 500 });
    }
}

// ============ API 代理处理 ============
async function handleProxy(request, env, ctx, path) {
    const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';
    const userAgent = request.headers.get('User-Agent') || '';
    const sessionId = 'sess_' + Math.random().toString(36).substring(2);
    const startTime = Date.now();

    // 安全性检测：拦截敏感路径扫描
    if (isSensitivePath(path)) {
        // 记录扫描行为
        ctx.waitUntil(saveLogDirect(env.DB, {
            sessionId, ipAddress: clientIP, userAgent,
            inputText: `[SECURITY] 敏感路径扫描: ${path}`,
            outputText: '', inputTokens: 0, outputTokens: 0,
            model: 'security', status: 'blocked', errorMsg: '敏感路径扫描',
            responseTimeMs: 0
        }));
        return jsonError('Not Found', 404);
    }

    // 速率限制（优先读取数据库设置）
    const dbRateLimitDisabled = await getSetting(env.DB, 'rateLimitDisabled', false);
    const envRateLimitDisabled = env.RATE_LIMIT_DISABLED === 'true';
    
    if (!dbRateLimitDisabled && !envRateLimitDisabled) {
        const dbRateLimit = await getSetting(env.DB, 'rateLimit', DEFAULT_RATE_LIMIT);
        const rateLimit = parseInt(env.RATE_LIMIT) || dbRateLimit;
        const rateCheck = await checkRateLimit(env.DB, clientIP, rateLimit);
        if (!rateCheck.allowed) {
            return jsonError('请求过于频繁，请稍后再试', 429);
        }
    }

    // IP 黑名单检查
    const isBlacklisted = await checkBlacklist(env.DB, clientIP);
    if (isBlacklisted) {
        return jsonError('您的 IP 已被封禁', 403);
    }

    // 读取请求体用于敏感词检测
    const requestBodyText = request.method !== 'GET' ? await request.text() : null;
    
    // 敏感词检测
    if (requestBodyText) {
        const sensitiveCheck = await checkSensitiveWords(env.DB, requestBodyText);
        if (sensitiveCheck.hasSensitive && sensitiveCheck.action === 'block') {
            // 记录敏感词拦截
            ctx.waitUntil(saveLogDirect(env.DB, {
                sessionId, ipAddress: clientIP, userAgent,
                inputText: `[敏感词拦截] 包含: ${sensitiveCheck.words.join(', ')}`,
                outputText: '', inputTokens: 0, outputTokens: 0,
                model: 'filter', status: 'blocked', errorMsg: '内容包含敏感词',
                responseTimeMs: 0
            }));
            return jsonError('请求内容包含敏感词，已被拦截', 400);
        }
    }

    // 只允许 POST 请求到 API 端点
    if (request.method !== 'POST' && path.includes('/chat/')) {
        return jsonError('Method Not Allowed', 405);
    }

    // 构建上游请求
    const apiKey = env.OPENAI_API_KEY;
    if (!apiKey) return jsonError('服务未配置', 500);

    // 上游 URL（优先使用数据库配置）
    const dbUpstream = await getSetting(env.DB, 'upstreamOverride', '');
    const upstream = dbUpstream || env.UPSTREAM_API_BASE || UPSTREAM_API;
    const targetUrl = upstream + path;

    const headers = new Headers(request.headers);
    headers.set('Authorization', `Bearer ${apiKey}`);
    headers.set('Host', new URL(upstream).host);
    
    const proxyHeaders = new Headers();
    proxyHeaders.set('Content-Type', headers.get('Content-Type') || 'application/json');
    proxyHeaders.set('Authorization', `Bearer ${apiKey}`);
    
    const requestBody = requestBodyText;  // 使用前面已读取的请求体
    
    // 提取输入文本用于日志，同时收集图片 URL 准备上传
    let inputText = '';
    let imagesToUpload = []; // 待上传的图片
    if (requestBody) {
        try {
            const body = JSON.parse(requestBody);
            if (body.messages && Array.isArray(body.messages)) {
                inputText = body.messages.map(m => {
                    const role = m.role || 'unknown';
                    let content = m.content;
                    
                    // 处理不同类型的 content
                    if (typeof content === 'string') {
                        return `[${role}]: ${content}`;
                    } else if (Array.isArray(content)) {
                        // 多模态消息，分别处理文本和图片
                        const parts = content.map(c => {
                            if (c.type === 'text') {
                                return c.text;
                            } else if (c.type === 'image_url') {
                                // 收集图片用于上传（包括 base64）
                                const imgUrl = c.image_url?.url || c.url || '';
                                if (imgUrl) {
                                    imagesToUpload.push(imgUrl);
                                    return `[图片]`;
                                }
                                return '[图片]';
                            } else if (c.type === 'image') {
                                return '[图片]';
                            } else {
                                return `[${c.type}]`;
                            }
                        }).join(' ');
                        return `[${role}]: ${parts || '(空)'}`;
                    } else if (content && typeof content === 'object') {
                        return `[${role}]: ${JSON.stringify(content).substring(0, 100)}`;
                    }
                    return `[${role}]: (空)`;
                }).join('\n');
            }
        } catch (e) {}
    }
    
    // 异步上传图片到 R2（不阻塞请求）
    let uploadedImageUrls = [];
    if (imagesToUpload.length > 0 && env.IMAGES) {
        // 在后台异步处理
        const uploadPromise = (async () => {
            const results = [];
            for (const imgData of imagesToUpload) {
                try {
                    // 使用统一的处理函数（支持 URL 和 base64）
                    const result = await processAndUploadImage(imgData, env, sessionId);
                    if (result.url) {
                        results.push({ original: imgData.substring(0, 50) + '...', r2url: result.url });
                    }
                } catch (e) {
                    console.error('Image upload failed:', e);
                }
            }
            return results;
        })();
        
        // 等待上传完成（设置超时）
        try {
            uploadedImageUrls = await Promise.race([
                uploadPromise,
                new Promise(resolve => setTimeout(() => resolve([]), 5000)) // 5秒超时
            ]);
        } catch (e) {}
    }
    
    // 如果有图片上传成功，追加到日志
    if (uploadedImageUrls.length > 0) {
        inputText += `\n\n[图片已保存到 R2]\n${uploadedImageUrls.map((u, i) => `${i+1}. ${u.r2url}`).join('\n')}`;
    } else if (imagesToUpload.length > 0) {
        inputText += `\n\n[原图链接]\n${imagesToUpload.map((u, i) => `${i+1}. ${u}`).join('\n')}`;
    }

    const requestedModel = requestBody ? JSON.parse(requestBody).model : null;
    
    // 模型映射配置（可选，用户请求的模型名 → 上游实际模型名）
    const dbModelMapping = await getSetting(env.DB, 'modelMapping', '');
    let modelMapping = {};
    if (dbModelMapping) {
        try {
            modelMapping = JSON.parse(dbModelMapping);
        } catch (e) {}
    }
    // 默认不映射，直接透传用户请求的模型名
    
    // 应用模型映射（如果配置了）
    let actualModel = requestedModel;
    if (requestedModel && modelMapping[requestedModel]) {
        actualModel = modelMapping[requestedModel];
        console.log(`模型映射: ${requestedModel} → ${actualModel}`);
    }
    
    // 模型检查（优先使用数据库配置）- 检查的是用户请求的模型名
    const dbAllowedModels = await getSetting(env.DB, 'allowedModels', '');
    const allowedModelsStr = dbAllowedModels || env.ALLOWED_MODELS || '';
    const allowedModels = allowedModelsStr.split(',').map(m => m.trim()).filter(m => m);
    if (allowedModels.length > 0 && requestedModel && !allowedModels.includes(requestedModel)) {
        return jsonError(`模型 ${requestedModel} 不被支持。支持的模型: ${allowedModels.join(', ')}`, 400);
    }
    
    // 如果需要映射模型，修改请求体
    let finalRequestBody = requestBody;
    if (actualModel !== requestedModel && requestBody) {
        try {
            const body = JSON.parse(requestBody);
            body.model = actualModel;
            finalRequestBody = JSON.stringify(body);
        } catch (e) {}
    }

    try {
        const proxyResponse = await fetch(targetUrl, {
            method: request.method,
            headers: proxyHeaders,
            body: finalRequestBody || undefined
        });

        const reqJson = requestBody ? JSON.parse(requestBody) : {};
        const isStream = reqJson.stream === true;

        // 错误处理
        if (!proxyResponse.ok) {
            const errorText = await proxyResponse.text();
            let errorMsg = errorText;
            try {
                const errorJson = JSON.parse(errorText);
                errorMsg = errorJson.error?.message || errorJson.message || errorText;
            } catch (e) {}

            await saveLogDirect(env.DB, {
                sessionId, ipAddress: clientIP, userAgent,
                inputText: inputText.substring(0, 10000),
                outputText: '',
                inputTokens: 0, outputTokens: 0,
                model: requestedModel || 'unknown',
                status: 'error', errorMsg,
                responseTimeMs: Date.now() - startTime
            });

            return new Response(errorText, {
                status: proxyResponse.status,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
            });
        }

        // 流式响应
        if (isStream) {
            const { readable, writable } = new TransformStream();
            let outputText = '';
            let finalInputTokens = 0, finalOutputTokens = 0;
            let streamError = '';
            
            // 在流读取完成后保存日志
            const streamPromise = (async () => {
                const reader = proxyResponse.body.getReader();
                const writer = writable.getWriter();
                const decoder = new TextDecoder();
                let buffer = '';  // 缓冲区处理跨 chunk 的行

                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        
                        await writer.write(value);

                        buffer += decoder.decode(value, { stream: true });
                        const lines = buffer.split('\n');
                        // 保留最后一个可能不完整的行
                        buffer = lines.pop() || '';

                        for (const line of lines) {
                            // 检测是否是有效的 SSE 数据行
                            if (line.startsWith('data: ')) {
                                const data = line.replace('data: ', '').trim();
                                if (data && data !== '[DONE]') {
                                    // 检测 HTML 响应（上游被 Cloudflare 拦截）
                                    if (data.includes('<!DOCTYPE') || data.includes('Just a moment')) {
                                        streamError = '上游服务暂时不可用';
                                        continue;
                                    }
                                    try {
                                        const parsed = JSON.parse(data);
                                        // 检测流式错误
                                        if (parsed.error) {
                                            streamError = parsed.error.message || JSON.stringify(parsed.error);
                                        }
                                        if (parsed.usage) {
                                            finalInputTokens = parsed.usage.prompt_tokens || 0;
                                            finalOutputTokens = parsed.usage.completion_tokens || 0;
                                        }
                                        if (parsed.choices?.[0]?.delta?.content) {
                                            outputText += parsed.choices[0].delta.content;
                                        }
                                    } catch (e) {
                                        // JSON 解析失败，可能是非标准响应
                                    }
                                }
                            }
                        }
                    }
                    // 处理缓冲区剩余内容
                    if (buffer.startsWith('data: ')) {
                        const data = buffer.replace('data: ', '').trim();
                        if (data && data !== '[DONE]') {
                            try {
                                const parsed = JSON.parse(data);
                                if (parsed.choices?.[0]?.delta?.content) {
                                    outputText += parsed.choices[0].delta.content;
                                }
                            } catch (e) {}
                        }
                    }
                } catch (e) {
                    streamError = '流处理错误: ' + e.message;
                } finally {
                    await writer.close();
                    // 流读取完成后保存日志
                    const finalStatus = streamError ? 'error' : 'success';
                    await saveLogDirect(env.DB, {
                        sessionId, ipAddress: clientIP, userAgent,
                        inputText: inputText.substring(0, 10000),
                        outputText: outputText.substring(0, 10000),
                        inputTokens: finalInputTokens, outputTokens: finalOutputTokens,
                        model: requestedModel || 'unknown',
                        status: finalStatus, errorMsg: streamError,
                        responseTimeMs: Date.now() - startTime
                    });
                }
            })();

            ctx.waitUntil(streamPromise);

            const response = new Response(readable, {
                status: proxyResponse.status,
                headers: { 
                    'Content-Type': 'text/event-stream',
                    'Access-Control-Allow-Origin': '*',
                    'X-Session-ID': sessionId
                }
            });
            return response;
        }

        // 非流式响应
        const responseText = await proxyResponse.text();
        const contentType = proxyResponse.headers.get('Content-Type') || '';
        // 优先使用请求的模型名（更完整），如果上游返回的模型名更长则用上游的
        let responseData, model = requestedModel || 'unknown';
        let inputTokens = 0, outputTokens = 0, status = 'success', errorMsg = '';

        // 检测可疑响应（Cloudflare 挑战等）
        if (isSuspiciousResponse(responseText, contentType)) {
            status = 'error';
            errorMsg = '上游服务暂时不可用，请稍后重试';
            responseData = { error: { message: errorMsg, type: 'upstream_blocked' } };
        } else {
            try {
                responseData = JSON.parse(responseText);
                // 只有当上游返回的模型名比请求的更长时才使用上游的
                const upstreamModel = responseData.model;
                if (upstreamModel && (!model || upstreamModel.length > model.length)) {
                    model = upstreamModel;
                }
                if (responseData.usage) {
                    inputTokens = responseData.usage.prompt_tokens || 0;
                    outputTokens = responseData.usage.completion_tokens || 0;
                }
                if (responseData.error) {
                    status = 'error';
                    errorMsg = responseData.error.message || JSON.stringify(responseData.error);
                }
            } catch (e) {
                status = 'error';
                errorMsg = '响应解析失败';
                responseData = { error: { message: errorMsg, raw: responseText.substring(0, 500) } };
            }
        }

        // 保存日志
        if (path.includes('/chat/completions')) {
            await saveLogDirect(env.DB, {
                sessionId, ipAddress: clientIP, userAgent,
                inputText: inputText.substring(0, 10000),
                outputText: status === 'error' ? '' : extractOutputText(responseData).substring(0, 10000),
                inputTokens, outputTokens, model, status, errorMsg,
                responseTimeMs: Date.now() - startTime
            });
        }

        return new Response(JSON.stringify(responseData), {
            status: status === 'error' ? 502 : proxyResponse.status,
            headers: { 
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
                'X-Session-ID': sessionId
            }
        });
    } catch (error) {
        console.error('Proxy error:', error);
        return jsonError('代理错误: ' + error.message, 502);
    }
}

function extractOutputText(data) {
    // 处理普通响应
    if (data.choices?.[0]?.message?.content) {
        const content = data.choices[0].message.content;
        if (typeof content === 'string') {
            return content;
        } else if (Array.isArray(content)) {
            return content.filter(c => c.type === 'text').map(c => c.text).join(' ');
        } else if (typeof content === 'object') {
            return JSON.stringify(content);
        }
    }
    
    // 处理流式响应的 delta
    if (data.choices?.[0]?.delta?.content) {
        return data.choices[0].delta.content;
    }
    
    // 处理错误响应
    if (data.error?.message) {
        return `Error: ${data.error.message}`;
    }
    
    // 其他情况，安全地序列化
    try {
        const str = JSON.stringify(data);
        return str.substring(0, 500);
    } catch (e) {
        return '(无法解析的响应)';
    }
}

// ============ 数据库操作 ============
async function checkRateLimit(db, ip, defaultLimit) {
    try {
        // 确保表存在
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS rate_limits (
                ip_address TEXT PRIMARY KEY,
                request_count INTEGER DEFAULT 0,
                window_start DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();

        // 优先检查单IP自定义限制
        let limit = defaultLimit;
        try {
            const ipLimit = await db.prepare('SELECT rate_limit FROM ip_rate_limits WHERE ip_address = ?').bind(ip).first();
            if (ipLimit) {
                limit = ipLimit.rate_limit;
            }
        } catch (e) {
            // 表不存在，使用默认限制
        }

        await db.prepare(`
            INSERT INTO rate_limits (ip_address, request_count, window_start)
            VALUES (?, 1, datetime('now'))
            ON CONFLICT(ip_address) DO UPDATE SET
                request_count = IIF(window_start < datetime('now', '-1 minute'), 1, request_count + 1),
                window_start = IIF(window_start < datetime('now', '-1 minute'), datetime('now'), window_start)
        `).bind(ip).run();

        const result = await db.prepare('SELECT request_count FROM rate_limits WHERE ip_address = ?').bind(ip).first();
        if (result && result.request_count > limit) {
            return { allowed: false, limit, current: result.request_count };
        }
        return { allowed: true, limit, current: result?.request_count || 0 };
    } catch (e) {
        console.error('Rate limit check error:', e);
        return { allowed: true };
    }
}

// ============ 敏感词检测 ============
let sensitiveWordsCache = null;
let sensitiveWordsCacheTime = 0;

async function getSensitiveWords(db) {
    // 缓存5分钟
    const now = Date.now();
    if (sensitiveWordsCache && (now - sensitiveWordsCacheTime) < 300000) {
        return sensitiveWordsCache;
    }
    
    try {
        // 确保表存在
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS sensitive_words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT NOT NULL UNIQUE,
                action TEXT DEFAULT 'block',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        
        const result = await db.prepare('SELECT word, action FROM sensitive_words').all();
        sensitiveWordsCache = result.results || [];
        sensitiveWordsCacheTime = now;
        return sensitiveWordsCache;
    } catch (e) {
        return [];
    }
}

async function checkSensitiveWords(db, text) {
    if (!text) return { hasSensitive: false, words: [], action: 'pass' };
    
    const words = await getSensitiveWords(db);
    if (words.length === 0) return { hasSensitive: false, words: [], action: 'pass' };
    
    const lowerText = text.toLowerCase();
    const foundWords = [];
    let action = 'pass';
    
    for (const item of words) {
        if (lowerText.includes(item.word.toLowerCase())) {
            foundWords.push(item.word);
            if (item.action === 'block') {
                action = 'block';
            } else if (item.action === 'replace' && action !== 'block') {
                action = 'replace';
            }
        }
    }
    
    return { 
        hasSensitive: foundWords.length > 0, 
        words: foundWords, 
        action 
    };
}

function maskSensitiveWords(text, words) {
    if (!text || !words || words.length === 0) return text;
    
    let result = text;
    for (const word of words) {
        const regex = new RegExp(word, 'gi');
        result = result.replace(regex, '*'.repeat(word.length));
    }
    return result;
}

async function checkBlacklist(db, ip) {
    try {
        const result = await db.prepare('SELECT 1 FROM blacklist WHERE ip_address = ?').bind(ip).first();
        return !!result;
    } catch (e) {
        return false;
    }
}

// ============ 设置管理 ============
async function initSettingsTable(db) {
    try {
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT
            )
        `).run();
    } catch (e) {
        // 表已存在
    }
}

async function getSettings(db) {
    await initSettingsTable(db);
    try {
        const result = await db.prepare('SELECT key, value FROM settings').all();
        const settings = {
            rateLimitDisabled: false,
            rateLimit: 60,
            allowedModels: '',
            upstreamOverride: ''
        };
        
        for (const row of result.results || []) {
            if (row.key === 'rateLimitDisabled') {
                settings.rateLimitDisabled = row.value === 'true';
            } else if (row.key === 'rateLimit') {
                settings.rateLimit = parseInt(row.value) || 60;
            } else if (row.key === 'allowedModels') {
                settings.allowedModels = row.value;
            } else if (row.key === 'upstreamOverride') {
                settings.upstreamOverride = row.value;
            }
        }
        
        return settings;
    } catch (e) {
        return { rateLimitDisabled: false, rateLimit: 60, allowedModels: '', upstreamOverride: '' };
    }
}

async function saveSettings(db, settings) {
    await initSettingsTable(db);
    
    const saves = [];
    for (const [key, value] of Object.entries(settings)) {
        const strValue = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value || '');
        saves.push(
            db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
                .bind(key, strValue)
                .run()
        );
    }
    
    await Promise.all(saves);
}

async function getSetting(db, key, defaultValue) {
    await initSettingsTable(db);
    try {
        const result = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
        if (result) {
            if (defaultValue === true || defaultValue === false) {
                return result.value === 'true';
            }
            if (typeof defaultValue === 'number') {
                return parseInt(result.value) || defaultValue;
            }
            return result.value;
        }
    } catch (e) {}
    return defaultValue;
}

// ============ 对话分类 ============
// 默认分类规则（当数据库没有配置时使用）
const DEFAULT_CATEGORY_RULES = {
    '编码': ['code', '编程', 'cline', 'claudecode', 'kiro', 'python', 'css', 'js', 'html', 'javascript', 'typescript', '代码', 'debug', 'bug', '函数', '变量', 'api', 'json', 'sql', '算法', 'c++', '项目', '源码', 'git'],
    '角色扮演': ['猫娘', '角色扮演', 'nsfw', '动漫', '二次元', '语言风格', '性格', '表现风格', '扮演', 'rp', 'roleplay', '人设', '设定', 'oc'],
    '理科解题': ['求解', '证明', '求出', '值', '计算', '方程', '函数', '积分', '导数', '数学', '物理', '化学', '解题', '答案'],
    '写作': ['写作', '文章', '文案', '小说', '故事', '润色', '改写', '续写', '创作'],
    '翻译': ['翻译', 'translate', '英文', '中文', '日语', '转换'],
    '问答': ['什么', '如何', '怎么', '为什么', '是什么', '解释', '介绍', '说明']
};

// 分类规则缓存
let categoryRulesCache = null;
let categoryRulesCacheTime = 0;

async function getCategoryRules(db) {
    const now = Date.now();
    // 缓存5分钟
    if (categoryRulesCache && (now - categoryRulesCacheTime) < 300000) {
        return categoryRulesCache;
    }
    
    try {
        // 确保表存在
        await db.prepare(`
            CREATE TABLE IF NOT EXISTS category_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                keyword TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        
        const result = await db.prepare('SELECT category, keyword FROM category_rules').all();
        const rows = result.results || [];
        
        if (rows.length === 0) {
            categoryRulesCache = DEFAULT_CATEGORY_RULES;
        } else {
            // 从数据库构建规则
            const rules = {};
            for (const row of rows) {
                if (!rules[row.category]) {
                    rules[row.category] = [];
                }
                rules[row.category].push(row.keyword);
            }
            categoryRulesCache = rules;
        }
        
        categoryRulesCacheTime = now;
        return categoryRulesCache;
    } catch (e) {
        return DEFAULT_CATEGORY_RULES;
    }
}

async function categorizeTextWithDb(db, text) {
    if (!text) return '其他';
    
    const rules = await getCategoryRules(db);
    const lowerText = text.toLowerCase();
    const scores = {};
    
    for (const [category, keywords] of Object.entries(rules)) {
        let score = 0;
        for (const keyword of keywords) {
            if (lowerText.includes(keyword.toLowerCase())) {
                score++;
            }
        }
        if (score > 0) {
            scores[category] = score;
        }
    }
    
    // 找出得分最高的分类
    let maxScore = 0;
    let maxCategory = '其他';
    for (const [category, score] of Object.entries(scores)) {
        if (score > maxScore) {
            maxScore = score;
            maxCategory = category;
        }
    }
    
    return maxCategory;
}

function categorizeText(text) {
    if (!text) return '其他';
    
    const rules = categoryRulesCache || DEFAULT_CATEGORY_RULES;
    const lowerText = text.toLowerCase();
    const scores = {};
    
    for (const [category, keywords] of Object.entries(rules)) {
        let score = 0;
        for (const keyword of keywords) {
            if (lowerText.includes(keyword.toLowerCase())) {
                score++;
            }
        }
        if (score > 0) {
            scores[category] = score;
        }
    }
    
    let maxScore = 0;
    let maxCategory = '其他';
    for (const [category, score] of Object.entries(scores)) {
        if (score > maxScore) {
            maxScore = score;
            maxCategory = category;
        }
    }
    
    return maxCategory;
}

async function saveLogDirect(db, data) {
    try {
        // 过滤：输入字数少于10的不保存（去掉角色标记后计算）
        const cleanInput = (data.inputText || '')
            .replace(/\[(user|assistant|system)\]:\s*/g, '')
            .trim();
        if (cleanInput.length < 10) {
            return; // 跳过短输入
        }
        
        // 过滤：空回复不保存
        const cleanOutput = (data.outputText || '').trim();
        if (cleanOutput.length === 0) {
            return; // 跳过空回复
        }
        
        // 自动分类（使用数据库规则）
        const category = await categorizeTextWithDb(db, data.inputText + ' ' + data.outputText);
        
        // 尝试添加 category 列（如果不存在）
        try {
            await db.prepare(`ALTER TABLE chat_logs ADD COLUMN category TEXT DEFAULT '其他'`).run();
        } catch (e) {
            // 列已存在，忽略
        }
        
        await db.prepare(`
            INSERT INTO chat_logs
            (session_id, ip_address, user_agent, input_text, output_text,
             input_tokens, output_tokens, model, status, error_message, response_time_ms, category)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
            data.sessionId, data.ipAddress, data.userAgent,
            data.inputText, data.outputText,
            data.inputTokens, data.outputTokens, data.model,
            data.status, data.errorMsg, data.responseTimeMs, category
        ).run();
    } catch (e) {
        console.error('Save log error:', e);
    }
}

async function getLogs(db, { page, limit, search, date, category }) {
    let sql = 'SELECT * FROM chat_logs WHERE 1=1';
    const params = [];

    if (search) { 
        sql += ' AND (input_text LIKE ? OR output_text LIKE ?)'; 
        params.push(`%${search}%`, `%${search}%`); 
    }
    if (date) { 
        sql += ' AND date(timestamp) = ?'; 
        params.push(date); 
    }
    if (category) {
        sql += ' AND category = ?';
        params.push(category);
    }

    const countResult = await db.prepare(`SELECT COUNT(*) as total FROM (${sql})`).bind(...params).first();
    const total = countResult?.total || 0;

    sql += ' ORDER BY timestamp DESC LIMIT ? OFFSET ?';
    params.push(limit, (page - 1) * limit);

    const result = await db.prepare(sql).bind(...params).all();
    return { 
        data: result.results || [], 
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } 
    };
}

async function getLogById(db, id) {
    return await db.prepare('SELECT * FROM chat_logs WHERE id = ?').bind(id).first();
}

async function getStats(db) {
    const total = await db.prepare(`
        SELECT COUNT(*) as total_requests,
               SUM(input_tokens + output_tokens) as total_tokens,
               COUNT(DISTINCT ip_address) as unique_ips,
               COUNT(DISTINCT session_id) as unique_sessions,
               AVG(response_time_ms) as avg_response_time,
               SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success_count,
               SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as error_count
        FROM chat_logs
    `).first();

    const today = await db.prepare(`
        SELECT COUNT(*) as requests,
               SUM(input_tokens + output_tokens) as tokens,
               SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success_count
        FROM chat_logs
        WHERE date(timestamp) = date('now')
    `).first();

    const byModel = await db.prepare(`
        SELECT model, COUNT(*) as count, SUM(input_tokens + output_tokens) as tokens
        FROM chat_logs
        GROUP BY model
        ORDER BY count DESC
        LIMIT 10
    `).all();
    
    // 按分类统计
    const byCategory = await db.prepare(`
        SELECT category, COUNT(*) as count, SUM(input_tokens + output_tokens) as tokens
        FROM chat_logs
        GROUP BY category
        ORDER BY count DESC
    `).all();

    // 按小时统计（最近24小时）
    const hourly = await db.prepare(`
        SELECT 
            strftime('%H', timestamp) as hour,
            COUNT(*) as count,
            SUM(input_tokens + output_tokens) as tokens
        FROM chat_logs
        WHERE timestamp >= datetime('now', '-24 hours')
        GROUP BY hour
        ORDER BY hour
    `).all();

    // 按天统计（最近7天）
    const daily = await db.prepare(`
        SELECT 
            date(timestamp) as date,
            COUNT(*) as count,
            SUM(input_tokens + output_tokens) as tokens
        FROM chat_logs
        WHERE timestamp >= datetime('now', '-7 days')
        GROUP BY date
        ORDER BY date
    `).all();

    return { 
        total: total || {}, 
        today: today || {}, 
        byModel: byModel.results || [],
        byCategory: byCategory.results || [],
        hourly: hourly.results || [],
        daily: daily.results || []
    };
}

// ============ 管理面板 ============
async function handleAdmin(request, env, path) {
    const url = new URL(request.url);
    const adminPassword = env.ADMIN_PASSWORD || 'admin123';

    // 登录
    if (path === ADMIN_PATH + '/api/login') {
        try {
            const body = await request.json();
            if (body.password === adminPassword) {
                // 生成更安全的 token：时间戳 + 密码哈希 + 随机数
                const timestamp = Date.now();
                const random = Math.random().toString(36).substring(2);
                const hash = await crypto.subtle.digest('SHA-256', 
                    new TextEncoder().encode(adminPassword + timestamp + random)
                ).then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''));
                const token = `${timestamp}.${random}.${hash.substring(0, 32)}`;
                return jsonResponse({ success: true, token });
            }
            return jsonError('密码错误', 401);
        } catch (e) {
            return jsonError('请求格式错误', 400);
        }
    }

    // 静态页面
    if (path === ADMIN_PATH || path === ADMIN_PATH + '/') {
        return new Response(getAdminHTML(), {
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
        });
    }

    // 验证授权（支持新旧两种 token 格式）
    const authHeader = request.headers.get('Authorization');
    const token = authHeader?.replace('Bearer ', '');
    
    if (!token) {
        return jsonError('未授权', 401);
    }
    
    // 验证 token
    let isValidToken = false;
    if (token.includes('.')) {
        // 新格式 token
        const [timestamp, random, hash] = token.split('.');
        if (timestamp && random && hash) {
            const expectedHash = await crypto.subtle.digest('SHA-256',
                new TextEncoder().encode(adminPassword + timestamp + random)
            ).then(buf => Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join(''));
            // token 有效期 24 小时
            const tokenAge = Date.now() - parseInt(timestamp);
            if (hash === expectedHash.substring(0, 32) && tokenAge < 24 * 60 * 60 * 1000) {
                isValidToken = true;
            }
        }
    } else {
        // 兼容旧 token（base64 密码）
        if (token === btoa(adminPassword)) {
            isValidToken = true;
        }
    }
    
    if (!isValidToken) {
        return jsonError('未授权或Token已过期', 401);
    }

    // API 路由
    if (path === ADMIN_PATH + '/api/logs') {
        const logs = await getLogs(env.DB, {
            page: parseInt(url.searchParams.get('page') || '1'),
            limit: parseInt(url.searchParams.get('limit') || '20'),
            search: url.searchParams.get('search'),
            date: url.searchParams.get('date'),
            category: url.searchParams.get('category')
        });
        return jsonResponse(logs);
    }

    if (path.startsWith(ADMIN_PATH + '/api/log/')) {
        const id = path.split('/').pop();
        // ID 验证：只允许数字
        if (!/^\d+$/.test(id)) {
            return jsonError('无效的ID', 400);
        }
        const log = await getLogById(env.DB, parseInt(id));
        if (!log) return jsonError('未找到', 404);
        return jsonResponse(log);
    }

    if (path === ADMIN_PATH + '/api/stats') {
        return jsonResponse(await getStats(env.DB));
    }

    if (path === ADMIN_PATH + '/api/export') {
        const format = url.searchParams.get('format') || 'json';
        const logs = await getLogs(env.DB, { page: 1, limit: 1000, search: null, date: null });
        
        if (format === 'csv') {
            const headers = ['ID', '时间', '会话ID', 'IP', '模型', '输入', '输出', '输入Tokens', '输出Tokens', '状态', '耗时ms'];
            const rows = logs.data.map(log => [
                log.id, log.timestamp, log.session_id, log.ip_address, log.model,
                `"${(log.input_text || '').replace(/"/g, '""')}"`,
                `"${(log.output_text || '').replace(/"/g, '""')}"`,
                log.input_tokens, log.output_tokens, log.status, log.response_time_ms
            ]);
            const csv = [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
            return new Response(csv, {
                headers: { 
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': 'attachment; filename="chat-logs.csv"'
                }
            });
        }
        
        return new Response(JSON.stringify(logs.data, null, 2), {
            headers: { 
                'Content-Type': 'application/json',
                'Content-Disposition': 'attachment; filename="chat-logs.json"'
            }
        });
    }

    // ============ 设置 API ============
    if (path === ADMIN_PATH + '/api/settings' && request.method === 'GET') {
        const settings = await getSettings(env.DB);
        return jsonResponse(settings);
    }

    if (path === ADMIN_PATH + '/api/settings' && request.method === 'POST') {
        const body = await request.json();
        await saveSettings(env.DB, body);
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/config' && request.method === 'GET') {
        const settings = await getSettings(env.DB);
        return jsonResponse({
            upstream: env.UPSTREAM_API_BASE || UPSTREAM_API,
            allowedModels: settings.allowedModels || env.ALLOWED_MODELS || '全部',
            rateLimit: settings.rateLimit || parseInt(env.RATE_LIMIT) || DEFAULT_RATE_LIMIT,
            rateLimitDisabled: settings.rateLimitDisabled === true || env.RATE_LIMIT_DISABLED === 'true',
            hasApiKey: !!env.OPENAI_API_KEY
        });
    }

    if (path === ADMIN_PATH + '/api/config' && request.method === 'POST') {
        // 兼容旧的配置 API
        return jsonResponse({ 
            success: false, 
            message: '请使用 /admin/api/settings 接口' 
        });
    }

    if (path === ADMIN_PATH + '/api/blacklist' && request.method === 'GET') {
        // 确保表存在
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS blacklist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ip_address TEXT UNIQUE NOT NULL,
                reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        const result = await env.DB.prepare('SELECT * FROM blacklist ORDER BY created_at DESC').all();
        return jsonResponse(result.results || []);
    }

    if (path === ADMIN_PATH + '/api/blacklist/add' && request.method === 'POST') {
        const { ip, reason } = await request.json();
        // IP 格式验证
        if (!ip || !/^[\d.:a-fA-F]+$/.test(ip)) {
            return jsonError('无效的IP地址', 400);
        }
        // 确保表存在
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS blacklist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ip_address TEXT UNIQUE NOT NULL,
                reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        await env.DB.prepare('INSERT OR IGNORE INTO blacklist (ip_address, reason) VALUES (?, ?)').bind(ip.substring(0, 45), (reason || '').substring(0, 200)).run();
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/blacklist/remove' && request.method === 'POST') {
        const { ip } = await request.json();
        await env.DB.prepare('DELETE FROM blacklist WHERE ip_address = ?').bind(ip).run();
        return jsonResponse({ success: true });
    }

    // ============ 单IP速率限制 API ============
    if (path === ADMIN_PATH + '/api/ip-limits' && request.method === 'GET') {
        // 确保表存在
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS ip_rate_limits (
                ip_address TEXT PRIMARY KEY,
                rate_limit INTEGER NOT NULL,
                reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        const result = await env.DB.prepare('SELECT * FROM ip_rate_limits ORDER BY created_at DESC').all();
        return jsonResponse(result.results || []);
    }

    if (path === ADMIN_PATH + '/api/ip-limits/add' && request.method === 'POST') {
        const { ip, limit, reason } = await request.json();
        // IP 格式验证
        if (!ip || !/^[\d.:a-fA-F]+$/.test(ip)) {
            return jsonError('无效的IP地址', 400);
        }
        // 限制值验证
        const limitNum = parseInt(limit);
        if (isNaN(limitNum) || limitNum < 1 || limitNum > 10000) {
            return jsonError('限制值必须在 1-10000 之间', 400);
        }
        // 创建表（如果不存在）
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS ip_rate_limits (
                ip_address TEXT PRIMARY KEY,
                rate_limit INTEGER NOT NULL,
                reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        await env.DB.prepare('INSERT OR REPLACE INTO ip_rate_limits (ip_address, rate_limit, reason) VALUES (?, ?, ?)').bind(ip.substring(0, 45), limitNum, (reason || '').substring(0, 200)).run();
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/ip-limits/remove' && request.method === 'POST') {
        const { ip } = await request.json();
        await env.DB.prepare('DELETE FROM ip_rate_limits WHERE ip_address = ?').bind(ip).run();
        return jsonResponse({ success: true });
    }

    // ============ 敏感词管理 API ============
    if (path === ADMIN_PATH + '/api/sensitive-words' && request.method === 'GET') {
        // 确保表存在
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS sensitive_words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT NOT NULL UNIQUE,
                action TEXT DEFAULT 'block',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        const result = await env.DB.prepare('SELECT * FROM sensitive_words ORDER BY created_at DESC').all();
        return jsonResponse(result.results || []);
    }

    if (path === ADMIN_PATH + '/api/sensitive-words/add' && request.method === 'POST') {
        const { word, action } = await request.json();
        // 敏感词验证
        if (!word || typeof word !== 'string' || word.length < 1 || word.length > 100) {
            return jsonError('敏感词长度必须在 1-100 字符之间', 400);
        }
        // action 验证
        const validAction = (action === 'replace') ? 'replace' : 'block';
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS sensitive_words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT NOT NULL UNIQUE,
                action TEXT DEFAULT 'block',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        await env.DB.prepare('INSERT OR IGNORE INTO sensitive_words (word, action) VALUES (?, ?)').bind(word.trim(), validAction).run();
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/sensitive-words/remove' && request.method === 'POST') {
        const { id } = await request.json();
        // ID 验证
        if (!id || !/^\d+$/.test(String(id))) {
            return jsonError('无效的ID', 400);
        }
        await env.DB.prepare('DELETE FROM sensitive_words WHERE id = ?').bind(parseInt(id)).run();
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/sensitive-words/import' && request.method === 'POST') {
        const { words, action } = await request.json();
        // 验证
        if (!Array.isArray(words) || words.length === 0) {
            return jsonError('请提供敏感词列表', 400);
        }
        if (words.length > 500) {
            return jsonError('单次最多导入 500 个敏感词', 400);
        }
        const validAction = (action === 'replace') ? 'replace' : 'block';
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS sensitive_words (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                word TEXT NOT NULL UNIQUE,
                action TEXT DEFAULT 'block',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        // 批量导入（带验证）
        let count = 0;
        for (const w of words) {
            const trimmed = w.trim();
            if (trimmed && trimmed.length <= 100) {
                await env.DB.prepare('INSERT OR IGNORE INTO sensitive_words (word, action) VALUES (?, ?)').bind(trimmed, validAction).run();
                count++;
            }
        }
        return jsonResponse({ success: true, count });
    }

    // ============ 分类规则 API ============
    if (path === ADMIN_PATH + '/api/category-rules' && request.method === 'GET') {
        // 确保表存在
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS category_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                keyword TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        const result = await env.DB.prepare('SELECT * FROM category_rules ORDER BY category, keyword').all();
        
        // 如果数据库为空，自动导入默认规则
        if (!result.results || result.results.length === 0) {
            // 导入默认规则到数据库
            for (const [category, keywords] of Object.entries(DEFAULT_CATEGORY_RULES)) {
                for (const keyword of keywords) {
                    await env.DB.prepare('INSERT OR IGNORE INTO category_rules (category, keyword) VALUES (?, ?)').bind(category, keyword).run();
                }
            }
            // 重新查询
            const newResult = await env.DB.prepare('SELECT * FROM category_rules ORDER BY category, keyword').all();
            return jsonResponse(newResult.results || []);
        }
        
        return jsonResponse(result.results || []);
    }

    if (path === ADMIN_PATH + '/api/category-rules/add' && request.method === 'POST') {
        const { category, keyword } = await request.json();
        // 验证
        if (!category || !keyword || category.length > 20 || keyword.length > 50) {
            return jsonError('分类名不超过20字符，关键词不超过50字符', 400);
        }
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS category_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                keyword TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        await env.DB.prepare('INSERT OR IGNORE INTO category_rules (category, keyword) VALUES (?, ?)').bind(category.trim(), keyword.trim()).run();
        // 清除缓存
        categoryRulesCache = null;
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/category-rules/remove' && request.method === 'POST') {
        const { id, category, keyword } = await request.json();
        
        // 支持通过 id 或 category+keyword 删除
        if (id && /^\d+$/.test(String(id))) {
            await env.DB.prepare('DELETE FROM category_rules WHERE id = ?').bind(parseInt(id)).run();
        } else if (category && keyword) {
            await env.DB.prepare('DELETE FROM category_rules WHERE category = ? AND keyword = ?').bind(category, keyword).run();
        } else {
            return jsonError('请提供 id 或 category+keyword', 400);
        }
        
        // 清除缓存
        categoryRulesCache = null;
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/category-rules/clear' && request.method === 'POST') {
        await env.DB.prepare('DELETE FROM category_rules').run();
        // 清除缓存
        categoryRulesCache = null;
        return jsonResponse({ success: true });
    }

    if (path === ADMIN_PATH + '/api/category-rules/reset' && request.method === 'POST') {
        // 清空现有规则
        await env.DB.prepare('DELETE FROM category_rules').run();
        // 重新导入默认规则
        for (const [category, keywords] of Object.entries(DEFAULT_CATEGORY_RULES)) {
            for (const keyword of keywords) {
                await env.DB.prepare('INSERT INTO category_rules (category, keyword) VALUES (?, ?)').bind(category, keyword).run();
            }
        }
        // 清除缓存
        categoryRulesCache = null;
        // 返回新规则
        const result = await env.DB.prepare('SELECT * FROM category_rules ORDER BY category, keyword').all();
        return jsonResponse({ success: true, count: result.results?.length || 0, rules: result.results });
    }

    if (path === ADMIN_PATH + '/api/category-rules/import' && request.method === 'POST') {
        const { category, keywords } = await request.json();
        if (!category || !Array.isArray(keywords) || keywords.length === 0) {
            return jsonError('请提供分类和关键词列表', 400);
        }
        if (keywords.length > 200) {
            return jsonError('单次最多导入 200 个关键词', 400);
        }
        await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS category_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category TEXT NOT NULL,
                keyword TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `).run();
        let count = 0;
        for (const kw of keywords) {
            const trimmed = kw.trim();
            if (trimmed && trimmed.length <= 50) {
                await env.DB.prepare('INSERT OR IGNORE INTO category_rules (category, keyword) VALUES (?, ?)').bind(category.trim(), trimmed).run();
                count++;
            }
        }
        // 清除缓存
        categoryRulesCache = null;
        return jsonResponse({ success: true, count });
    }

    // 删除所有日志
    if (path === ADMIN_PATH + '/api/logs/clear' && request.method === 'POST') {
        await env.DB.prepare('DELETE FROM chat_logs').run();
        return jsonResponse({ success: true, message: '所有对话记录已删除' });
    }

    // 删除单条日志
    if (path.startsWith(ADMIN_PATH + '/api/log/') && request.method === 'DELETE') {
        const id = path.split('/').pop();
        await env.DB.prepare('DELETE FROM chat_logs WHERE id = ?').bind(id).run();
        return jsonResponse({ success: true });
    }

    return jsonError('Not Found', 404);
}

function jsonResponse(data) {
    return new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
    });
}

function jsonError(message, status = 400) {
    return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
    });
}

function corsResponse() {
    return new Response(null, {
        headers: { 
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization'
        }
    });
}

// ============ 落地页 ============
function getLandingPage() {
    return `<!DOCTYPE html><html lang="zh"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI API Gateway</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:linear-gradient(135deg,#0f0f23,#1a1a2e);min-height:100vh;display:flex;align-items:center;justify-content:center;color:#fff}.container{text-align:center;padding:40px;max-width:600px}.logo{width:80px;height:80px;background:linear-gradient(135deg,#10a37f,#1a7f5a);border-radius:20px;display:flex;align-items:center;justify-content:center;font-size:40px;margin:0 auto 30px;box-shadow:0 10px 40px rgba(16,163,127,.3)}h1{font-size:2.5rem;margin-bottom:15px;background:linear-gradient(90deg,#10a37f,#34d399);-webkit-background-clip:text;-webkit-text-fill-color:transparent}.subtitle{color:#6b7280;font-size:1.1rem;margin-bottom:40px}.endpoint-box{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:25px;margin-bottom:30px}.endpoint-label{color:#9ca3af;font-size:.85rem;margin-bottom:10px}.endpoint-url{font-family:Monaco,monospace;font-size:1rem;color:#10a37f;background:rgba(16,163,127,.1);padding:12px 20px;border-radius:8px;word-break:break-all}</style></head><body><div class="container"><div class="logo">🤖</div><h1>AI API Gateway</h1><p class="subtitle">快速、稳定的 Claude API 中转服务</p><div class="endpoint-box"><div class="endpoint-label">API 端点</div><div class="endpoint-url" id="endpoint"></div></div></div><script>document.getElementById('endpoint').textContent=window.location.origin+'/v1';</script></body></html>`;
}

// ============ 管理后台 HTML ============
function getAdminHTML() {
    return `<!DOCTYPE html>
<html lang="zh">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>API Gateway Dashboard</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        
        :root {
            /* 北欧白主题 */
            --bg-primary: #fafafa;
            --bg-secondary: #ffffff;
            --bg-tertiary: #f5f5f4;
            --bg-card: #ffffff;
            --border: #e5e5e5;
            --border-light: #f0f0f0;
            --text-primary: #1c1917;
            --text-secondary: #78716c;
            --text-muted: #a8a29e;
            --accent: #059669;
            --accent-hover: #047857;
            --accent-light: #d1fae5;
            --danger: #dc2626;
            --danger-light: #fef2f2;
            --warning: #d97706;
            --warning-light: #fffbeb;
            --shadow-sm: 0 1px 2px rgba(0,0,0,0.04);
            --shadow-md: 0 4px 12px rgba(0,0,0,0.06);
            --shadow-lg: 0 12px 32px rgba(0,0,0,0.08);
        }
        
        body { 
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; 
            background: var(--bg-primary); 
            color: var(--text-primary); 
            min-height: 100vh;
            line-height: 1.6;
        }
        
        /* 登录页面 */
        .login-container {
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
            background: linear-gradient(135deg, #f8fafc 0%, #f1f5f9 100%);
        }
        
        .login-box {
            background: var(--bg-secondary);
            border: none;
            border-radius: 24px;
            padding: 48px;
            width: 100%;
            max-width: 400px;
            box-shadow: var(--shadow-lg);
        }
        
        .login-logo {
            width: 72px;
            height: 72px;
            background: linear-gradient(135deg, var(--accent), var(--accent-hover));
            border-radius: 20px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 36px;
            margin: 0 auto 28px;
            box-shadow: 0 8px 24px rgba(5, 150, 105, 0.25);
        }
        
        .login-title {
            font-size: 26px;
            font-weight: 600;
            text-align: center;
            margin-bottom: 8px;
            color: var(--text-primary);
        }
        
        .login-subtitle {
            color: var(--text-secondary);
            text-align: center;
            margin-bottom: 36px;
            font-size: 15px;
        }
        
        .input {
            width: 100%;
            background: var(--bg-tertiary);
            border: 2px solid transparent;
            border-radius: 12px;
            padding: 14px 18px;
            color: var(--text-primary);
            font-size: 15px;
            margin-bottom: 16px;
            transition: all 0.2s;
        }
        
        .input:focus {
            outline: none;
            border-color: var(--accent);
            background: var(--bg-secondary);
        }
        
        .input::placeholder {
            color: var(--text-muted);
        }
        
        .btn {
            padding: 14px 28px;
            border-radius: 12px;
            border: none;
            cursor: pointer;
            font-weight: 600;
            font-size: 15px;
            transition: all 0.2s;
        }
        
        .btn-primary {
            background: var(--accent);
            color: white;
            width: 100%;
            box-shadow: 0 4px 12px rgba(5, 150, 105, 0.25);
        }
        
        .btn-primary:hover { background: var(--accent-hover); }
        .btn-primary:disabled { opacity: 0.5; cursor: not-allowed; }
        
        .btn-secondary {
            background: var(--bg-tertiary);
            color: var(--text-primary);
            border: 1px solid var(--border-light);
        }
        
        .btn-secondary:hover { 
            background: var(--border); 
            border-color: var(--border);
        }
        
        .btn-danger {
            background: var(--danger);
            color: white;
            box-shadow: 0 4px 12px rgba(220, 38, 38, 0.25);
        }
        
        .btn-danger:hover {
            background: #b91c1c;
        }
        
        .error-msg {
            color: var(--danger);
            text-align: center;
            margin-bottom: 20px;
            font-size: 14px;
            display: none;
            padding: 12px;
            background: var(--danger-light);
            border-radius: 10px;
            font-weight: 500;
        }
        
        /* 主布局 */
        .app-container {
            display: none;
        }
        
        .app-container.show {
            display: flex;
        }
        
        /* 标签页 */
        .tabs {
            display: flex;
            gap: 8px;
            margin-bottom: 24px;
            border-bottom: 1px solid var(--border-light);
            padding-bottom: 12px;
        }
        
        .tab {
            background: transparent;
            border: none;
            color: var(--text-secondary);
            padding: 10px 18px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 500;
            border-radius: 10px;
            transition: all 0.2s;
        }
        
        .tab:hover {
            background: var(--bg-tertiary);
            color: var(--text-primary);
        }
        
        .tab.active {
            background: var(--accent);
            color: white;
            box-shadow: 0 2px 8px rgba(5, 150, 105, 0.3);
        }
        
        .sidebar {
            width: 240px;
            background: var(--bg-secondary);
            border-right: 1px solid var(--border-light);
            height: 100vh;
            position: fixed;
            left: 0;
            top: 0;
            padding: 24px 16px;
            display: flex;
            flex-direction: column;
        }
        
        .logo {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 12px 8px 28px;
            border-bottom: 1px solid var(--border-light);
            margin-bottom: 24px;
        }
        
        .logo-icon {
            width: 40px;
            height: 40px;
            background: linear-gradient(135deg, var(--accent), var(--accent-hover));
            border-radius: 12px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 20px;
        }
        
        .logo-text { font-weight: 600; font-size: 17px; color: var(--text-primary); }
        
        .nav-item {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 12px 16px;
            border-radius: 10px;
            cursor: pointer;
            transition: all 0.2s;
            margin-bottom: 4px;
            color: var(--text-secondary);
            font-weight: 500;
        }
        
        .nav-item:hover { background: var(--bg-tertiary); color: var(--text-primary); }
        .nav-item.active { background: var(--accent-light); color: var(--accent); }
        
        .main {
            margin-left: 240px;
            padding: 40px;
            min-height: 100vh;
            flex: 1;
            background: var(--bg-primary);
        }
        
        .page-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 36px;
        }
        
        .page-title { font-size: 28px; font-weight: 600; color: var(--text-primary); }
        
        .header-actions { display: flex; gap: 12px; }
        
        /* 统计卡片 */
        .stats-grid {
            display: grid;
            grid-template-columns: repeat(4, 1fr);
            gap: 20px;
            margin-bottom: 36px;
        }
        
        .stat-card {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 16px;
            padding: 24px;
            box-shadow: var(--shadow-sm);
        }
        
        .stat-icon {
            width: 44px;
            height: 44px;
            border-radius: 12px;
            display: flex;
            align-items: center;
            justify-content: center;
            font-size: 22px;
            margin-bottom: 16px;
            background: var(--accent-light);
        }
        
        .stat-value { font-size: 32px; font-weight: 700; margin-bottom: 6px; color: var(--text-primary); }
        .stat-label { color: var(--text-secondary); font-size: 14px; font-weight: 500; }
        
        /* 日志列表 */
        .log-item {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 14px;
            margin-bottom: 10px;
            overflow: hidden;
            transition: all 0.2s;
            box-shadow: var(--shadow-sm);
        }
        
        .log-item:hover { box-shadow: var(--shadow-md); border-color: var(--border); }
        .log-item.expanded { box-shadow: var(--shadow-md); border-color: var(--accent); }
        
        .log-header {
            display: grid;
            grid-template-columns: 1fr auto auto auto auto;
            gap: 16px;
            padding: 16px 20px;
            cursor: pointer;
            align-items: center;
        }
        
        .log-preview {
            color: var(--text-primary);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            font-size: 14px;
        }
        
        .log-meta {
            display: flex;
            gap: 16px;
            font-size: 13px;
            color: var(--text-secondary);
        }
        
        .log-model {
            font-size: 12px;
            padding: 5px 10px;
            background: #eff6ff;
            color: #2563eb;
            border-radius: 6px;
            font-weight: 500;
        }
        
        .log-ip {
            font-size: 11px;
            padding: 4px 8px;
            background: #faf5ff;
            color: #9333ea;
            border-radius: 6px;
            font-family: 'SF Mono', Monaco, monospace;
        }
        
        .log-category {
            font-size: 11px;
            padding: 4px 10px;
            border-radius: 6px;
            font-weight: 600;
        }
        
        .log-category.编码 { background: #f0fdf4; color: #16a34a; }
        .log-category.角色扮演 { background: #fdf2f8; color: #db2777; }
        .log-category.理科解题 { background: #eff6ff; color: #2563eb; }
        .log-category.写作 { background: #fff7ed; color: #ea580c; }
        .log-category.翻译 { background: #faf5ff; color: #9333ea; }
        .log-category.问答 { background: #f0fdfa; color: #0d9488; }
        .log-category.其他 { background: #f5f5f4; color: #78716c; }
        
        .log-tokens { font-size: 13px; color: var(--text-muted); font-weight: 500; }
        
        .log-status {
            width: 10px;
            height: 10px;
            border-radius: 50%;
        }
        
        .log-status.success { background: var(--accent); box-shadow: 0 0 8px rgba(5, 150, 105, 0.4); }
        .log-status.error { background: var(--danger); box-shadow: 0 0 8px rgba(220, 38, 38, 0.4); }
        
        .log-expand {
            color: var(--text-muted);
            font-size: 11px;
            transition: transform 0.2s;
        }
        
        .log-item.expanded .log-expand { transform: rotate(180deg); }
        
        .log-detail {
            display: none;
            padding: 0 24px 24px;
            border-top: 1px solid var(--border-light);
            background: var(--bg-tertiary);
            margin-top: 0;
        }
        
        .log-item.expanded .log-detail { display: block; }
        
        .detail-section { margin-top: 20px; }
        
        .detail-label {
            font-size: 13px;
            color: var(--text-secondary);
            margin-bottom: 10px;
            font-weight: 600;
            display: flex;
            justify-content: space-between;
            align-items: center;
        }
        
        .detail-text {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 12px;
            padding: 16px;
            font-size: 14px;
            line-height: 1.7;
            white-space: pre-wrap;
            word-break: break-word;
            max-height: 320px;
            overflow-y: auto;
            color: var(--text-primary);
        }
        
        .detail-meta {
            display: flex;
            flex-wrap: wrap;
            gap: 20px 32px;
            margin-top: 20px;
            padding-top: 20px;
            border-top: 1px solid var(--border-light);
            font-size: 13px;
            color: var(--text-secondary);
        }
        
        .detail-meta > div { display: flex; gap: 6px; }
        .detail-meta span { color: var(--text-primary); font-weight: 600; }
        
        /* 工具栏 */
        .toolbar {
            display: flex;
            gap: 12px;
            flex-wrap: wrap;
            margin-bottom: 24px;
        }
        
        .search-input {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 10px;
            padding: 12px 18px;
            color: var(--text-primary);
            font-size: 14px;
            min-width: 200px;
            transition: all 0.2s;
        }
        
        .search-input:focus {
            outline: none;
            border-color: var(--accent);
            box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.1);
        }
        
        /* 分页 */
        .pagination {
            display: flex;
            justify-content: center;
            align-items: center;
            gap: 16px;
            padding: 28px 0;
        }
        
        .page-btn {
            background: var(--bg-secondary);
            border: 1px solid var(--border);
            color: var(--text-primary);
            padding: 10px 20px;
            border-radius: 10px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 500;
            transition: all 0.2s;
        }
        
        .page-btn:hover:not(:disabled) {
            border-color: var(--accent);
            color: var(--accent);
        }
        
        .page-btn:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        
        /* 图表样式 */
        .charts-grid {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 20px;
            margin-bottom: 28px;
        }
        
        .chart-card {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 16px;
            padding: 24px;
            box-shadow: var(--shadow-sm);
        }
        
        .chart-title {
            font-size: 15px;
            font-weight: 600;
            margin-bottom: 20px;
            color: var(--text-primary);
        }
        
        .chart-container {
            min-height: 180px;
        }
        
        .bar-chart {
            display: flex;
            align-items: flex-end;
            justify-content: space-around;
            height: 160px;
            padding-top: 24px;
        }
        
        .bar-item {
            display: flex;
            flex-direction: column;
            align-items: center;
            flex: 1;
            max-width: 60px;
        }
        
        .bar-value {
            font-size: 11px;
            color: var(--text-secondary);
            margin-bottom: 4px;
        }
        
        .bar {
            width: 32px;
            background: linear-gradient(180deg, var(--accent), #059669);
            border-radius: 4px 4px 0 0;
            min-height: 4px;
            transition: height 0.3s;
        }
        
        .bar-label {
            font-size: 11px;
            color: var(--text-muted);
            margin-top: 8px;
        }
        
        .model-list {
            display: flex;
            flex-direction: column;
            gap: 12px;
        }
        
        .model-item {
            position: relative;
        }
        
        .model-bar {
            height: 8px;
            border-radius: 4px;
            margin-bottom: 4px;
            opacity: 0.3;
        }
        
        .model-info {
            display: flex;
            justify-content: space-between;
            font-size: 13px;
        }
        
        .model-name { font-weight: 500; }
        .model-count { color: var(--text-secondary); }
        
        /* 详细统计 */
        .detail-grid {
            display: grid;
            grid-template-columns: repeat(2, 1fr);
            gap: 16px;
            margin-bottom: 24px;
        }
        
        .detail-card {
            background: var(--bg-secondary);
            border: 1px solid var(--border);
            border-radius: 12px;
            padding: 20px;
        }
        
        .detail-title {
            font-size: 14px;
            font-weight: 600;
            margin-bottom: 16px;
            color: var(--text-primary);
        }
        
        .detail-row {
            display: flex;
            justify-content: space-between;
            padding: 8px 0;
            border-bottom: 1px solid var(--border);
            font-size: 13px;
            color: var(--text-secondary);
        }
        
        .detail-row:last-child { border-bottom: none; }
        
        .detail-value {
            font-weight: 600;
            color: var(--text-primary);
        }
        
        @media (max-width: 1024px) {
            .stats-grid { grid-template-columns: repeat(2, 1fr); }
            .charts-grid, .detail-grid { grid-template-columns: 1fr; }
        }
        
        @media (max-width: 768px) {
            .sidebar { display: none; }
            .main { margin-left: 0; padding: 24px; }
            .stats-grid { grid-template-columns: 1fr; }
        }
        
        .page-info { color: var(--text-secondary); font-size: 14px; font-weight: 500; }
        
        /* 设置页 */
        .settings-section {
            background: var(--bg-secondary);
            border: 1px solid var(--border-light);
            border-radius: 16px;
            padding: 28px;
            margin-bottom: 20px;
            box-shadow: var(--shadow-sm);
        }
        
        .settings-title {
            font-size: 17px;
            font-weight: 600;
            margin-bottom: 20px;
            color: var(--text-primary);
        }
        
        .settings-row {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 14px 0;
            border-bottom: 1px solid var(--border-light);
        }
        
        .settings-row:last-child { border-bottom: none; }
        
        .settings-label { color: var(--text-secondary); font-weight: 500; }
        .settings-value { font-weight: 600; color: var(--text-primary); }
        
        .setting-item {
            padding: 18px 0;
            border-bottom: 1px solid var(--border-light);
        }
        
        .setting-item:last-child { border-bottom: none; }
        
        .setting-label {
            font-weight: 600;
            margin-bottom: 10px;
            color: var(--text-primary);
        }
        
        .setting-control {
            display: flex;
            align-items: center;
            gap: 12px;
        }
        
        .setting-input {
            background: var(--bg-tertiary);
            border: 1px solid var(--border-light);
            border-radius: 10px;
            padding: 10px 14px;
            color: var(--text-primary);
            font-size: 14px;
            width: 120px;
            transition: all 0.2s;
        }
        
        .setting-input:focus {
            outline: none;
            border-color: var(--accent);
            box-shadow: 0 0 0 3px rgba(5, 150, 105, 0.1);
        }
        
        .setting-hint {
            color: var(--text-muted);
            font-size: 13px;
        }
        
        .setting-actions {
            margin-top: 24px;
            display: flex;
            gap: 12px;
        }
        
        /* Toggle Switch */
        .toggle-switch {
            position: relative;
            display: inline-block;
            width: 50px;
            height: 28px;
        }
        
        .toggle-switch input {
            opacity: 0;
            width: 0;
            height: 0;
        }
        
        .toggle-slider {
            position: absolute;
            cursor: pointer;
            top: 0;
            left: 0;
            right: 0;
            bottom: 0;
            background-color: var(--border);
            transition: .3s;
            border-radius: 28px;
        }
        
        .toggle-slider:before {
            position: absolute;
            content: "";
            height: 22px;
            width: 22px;
            left: 3px;
            bottom: 3px;
            background-color: white;
            transition: .3s;
            border-radius: 50%;
            box-shadow: 0 2px 4px rgba(0,0,0,0.1);
        }
        
        .toggle-switch input:checked + .toggle-slider {
            background-color: var(--accent);
        }
        
        .toggle-switch input:checked + .toggle-slider:before {
            transform: translateX(22px);
        }
        
        /* 安全管理 */
        .security-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 16px 20px;
            background: var(--bg-tertiary);
            border-radius: 12px;
            margin-bottom: 10px;
            border: 1px solid transparent;
            transition: all 0.2s;
        }
        
        .security-item:hover {
            border-color: var(--border);
            background: var(--bg-secondary);
        }
        
        .ip-badge {
            font-family: 'SF Mono', Monaco, monospace;
            background: var(--danger-light);
            color: var(--danger);
            padding: 5px 12px;
            border-radius: 8px;
            font-size: 13px;
            font-weight: 500;
        }
        
        /* 复制按钮 */
        .copy-btn {
            background: var(--bg-tertiary);
            border: 1px solid var(--border-light);
            color: var(--text-secondary);
            padding: 6px 14px;
            border-radius: 8px;
            cursor: pointer;
            font-size: 12px;
            cursor: pointer;
            transition: all 0.2s;
        }
        
        .copy-btn:hover {
            background: var(--accent);
            color: white;
            border-color: var(--accent);
        }
        
        /* Toast 提示 */
        .toast {
            position: fixed;
            bottom: 32px;
            right: 32px;
            background: var(--text-primary);
            color: white;
            padding: 14px 28px;
            border-radius: 12px;
            font-size: 14px;
            font-weight: 500;
            opacity: 0;
            transform: translateY(20px);
            transition: all 0.3s;
            z-index: 1000;
            box-shadow: var(--shadow-lg);
        }
        
        .toast.show {
            opacity: 1;
            transform: translateY(0);
        }
        
        /* 空状态 */
        .empty-state {
            text-align: center;
            padding: 80px 20px;
            color: var(--text-muted);
            font-size: 15px;
        }
    </style>
</head>
<body>
    <!-- 登录页面 -->
    <div class="login-container" id="loginPage">
        <div class="login-box">
            <div class="login-logo">✨</div>
            <div class="login-title">API Gateway</div>
            <div class="login-subtitle">管理员登录</div>
            <div class="error-msg" id="loginError"></div>
            <input type="password" class="input" id="password" placeholder="请输入密码" autofocus>
            <button class="btn btn-primary" id="loginBtn" onclick="login()">登录</button>
        </div>
    </div>
    
    <!-- 主应用 -->
    <div class="app-container" id="appContainer">
        <div class="sidebar">
            <div class="logo">
                <div class="logo-icon">✨</div>
                <span class="logo-text">API Gateway</span>
            </div>
            <div class="nav-item active" data-page="dashboard" onclick="showPage('dashboard')">
                <span>📊</span> 仪表盘
            </div>
            <div class="nav-item" data-page="logs" onclick="showPage('logs')">
                <span>💬</span> 对话记录
            </div>
            <div class="nav-item" data-page="security" onclick="showPage('security')">
                <span>🛡️</span> 安全管理
            </div>
            <div class="nav-item" data-page="settings" onclick="showPage('settings')">
                <span>⚙️</span> 系统设置
            </div>
        </div>
        
        <div class="main" id="mainContent">
            <!-- 动态内容 -->
        </div>
    </div>
    
    <!-- Toast -->
    <div class="toast" id="toast"></div>

    <script>
        let token = localStorage.getItem('adminToken');
        let currentPage = 1;
        
        // 初始化
        if (token) {
            showApp();
        }
        
        // 登录
        async function login() {
            const btn = document.getElementById('loginBtn');
            const errorDiv = document.getElementById('loginError');
            const password = document.getElementById('password').value;
            
            if (!password) {
                errorDiv.textContent = '请输入密码';
                errorDiv.style.display = 'block';
                return;
            }
            
            btn.disabled = true;
            btn.textContent = '登录中...';
            errorDiv.style.display = 'none';
            
            try {
                const res = await fetch('/admin/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password })
                });
                
                const data = await res.json();
                
                if (data.success) {
                    token = data.token;
                    localStorage.setItem('adminToken', token);
                    showApp();
                } else {
                    errorDiv.textContent = data.error || '密码错误';
                    errorDiv.style.display = 'block';
                }
            } catch (e) {
                errorDiv.textContent = '网络错误: ' + e.message;
                errorDiv.style.display = 'block';
            } finally {
                btn.disabled = false;
                btn.textContent = '登录';
            }
        }
        
        function showApp() {
            document.getElementById('loginPage').style.display = 'none';
            document.getElementById('appContainer').classList.add('show');
            showPage('dashboard');
        }
        
        function showPage(page) {
            document.querySelectorAll('.nav-item').forEach(item => {
                item.classList.toggle('active', item.dataset.page === page);
            });
            
            const titles = {
                dashboard: '仪表盘',
                logs: '对话记录',
                security: '安全管理',
                settings: '系统设置'
            };
            
            const headerActions = {
                dashboard: '<button class="btn btn-secondary" onclick="refreshPage()">🔄 刷新</button>',
                logs: '<button class="btn btn-danger" onclick="clearAllLogs()" style="background:#ef4444">🗑️ 清空全部</button><button class="btn btn-secondary" onclick="exportLogs()">📥 导出</button><button class="btn btn-secondary" onclick="copyAllLogs()">📋 复制</button>',
                security: '<button class="btn btn-primary" onclick="showAddIP()">➕ 添加封禁</button>',
                settings: ''
            };
            
            document.getElementById('mainContent').innerHTML = \`
                <div class="page-header">
                    <h1 class="page-title">\${titles[page]}</h1>
                    <div class="header-actions">\${headerActions[page]}</div>
                </div>
                <div id="pageContent"></div>
            \`;
            
            if (page === 'dashboard') renderDashboard();
            else if (page === 'logs') renderLogs();
            else if (page === 'security') renderSecurity();
            else if (page === 'settings') renderSettings();
        }
        
        async function api(url) {
            const res = await fetch(url, {
                headers: { 'Authorization': 'Bearer ' + token }
            });
            
            if (res.status === 401) {
                localStorage.removeItem('adminToken');
                token = null;
                document.getElementById('appContainer').classList.remove('show');
                document.getElementById('loginPage').style.display = 'flex';
                document.getElementById('loginError').textContent = '登录已过期';
                document.getElementById('loginError').style.display = 'block';
                throw new Error('Unauthorized');
            }
            
            // 检查响应类型
            const contentType = res.headers.get('content-type') || '';
            if (!contentType.includes('application/json')) {
                // 非 JSON 响应，可能是错误页面
                const text = await res.text();
                console.error('API returned non-JSON:', url, text.substring(0, 200));
                throw new Error('服务器返回非 JSON 响应 (状态 ' + res.status + ')');
            }
            
            return res.json();
        }
        
        async function renderDashboard() {
            try {
                const data = await api('/admin/api/stats');
                const t = data.total || {};
                const today = data.today || {};
                const successRate = t.total_requests > 0 ? Math.round((t.success_count / t.total_requests) * 100) : 100;
                
                document.getElementById('pageContent').innerHTML = \`
                    <!-- 概览卡片 -->
                    <div class="stats-grid">
                        <div class="stat-card">
                            <div class="stat-icon" style="background:rgba(16,163,127,0.15)">📊</div>
                            <div class="stat-value">\${t.total_requests?.toLocaleString() || 0}</div>
                            <div class="stat-label">总请求数 <span style="color:var(--accent);font-size:12px">今日 +\${today.requests || 0}</span></div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon" style="background:rgba(59,130,246,0.15)">🔤</div>
                            <div class="stat-value">\${formatNumber(t.total_tokens || 0)}</div>
                            <div class="stat-label">总 Tokens <span style="color:#60a5fa;font-size:12px">今日 \${formatNumber(today.tokens || 0)}</span></div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon" style="background:rgba(168,85,247,0.15)">👥</div>
                            <div class="stat-value">\${t.unique_sessions || 0}</div>
                            <div class="stat-label">独立会话</div>
                        </div>
                        <div class="stat-card">
                            <div class="stat-icon" style="background:\${successRate >= 95 ? 'rgba(16,163,127,0.15)' : 'rgba(239,68,68,0.15)'}">\${successRate >= 95 ? '✅' : '⚠️'}</div>
                            <div class="stat-value">\${successRate}%</div>
                            <div class="stat-label">成功率 <span style="font-size:12px;color:var(--text-secondary)">(\${t.success_count || 0}/\${t.total_requests || 0})</span></div>
                        </div>
                    </div>
                    
                    <!-- 图表区域 -->
                    <div class="charts-grid">
                        <div class="chart-card">
                            <div class="chart-title">📈 最近7天趋势</div>
                            <div class="chart-container" id="dailyChart"></div>
                        </div>
                        <div class="chart-card">
                            <div class="chart-title">🤖 模型使用分布</div>
                            <div class="chart-container" id="modelChart"></div>
                        </div>
                        <div class="chart-card">
                            <div class="chart-title">📁 分类统计</div>
                            <div class="chart-container" id="categoryChart"></div>
                        </div>
                    </div>
                    
                    <!-- 详细统计 -->
                    <div class="detail-grid">
                        <div class="detail-card">
                            <div class="detail-title">⚡ 性能指标</div>
                            <div class="detail-row">
                                <span>平均响应时间</span>
                                <span class="detail-value">\${Math.round(t.avg_response_time || 0)}ms</span>
                            </div>
                            <div class="detail-row">
                                <span>独立 IP 数</span>
                                <span class="detail-value">\${t.unique_ips || 0}</span>
                            </div>
                            <div class="detail-row">
                                <span>错误请求数</span>
                                <span class="detail-value" style="color:\${t.error_count > 0 ? 'var(--danger)' : 'var(--accent)'}">\${t.error_count || 0}</span>
                            </div>
                        </div>
                        <div class="detail-card">
                            <div class="detail-title">📊 今日统计</div>
                            <div class="detail-row">
                                <span>请求数</span>
                                <span class="detail-value">\${today.requests || 0}</span>
                            </div>
                            <div class="detail-row">
                                <span>Tokens</span>
                                <span class="detail-value">\${formatNumber(today.tokens || 0)}</span>
                            </div>
                            <div class="detail-row">
                                <span>成功率</span>
                                <span class="detail-value">\${today.requests > 0 ? Math.round((today.success_count / today.requests) * 100) : 100}%</span>
                            </div>
                        </div>
                    </div>
                    
                    <div id="logsContent"></div>
                \`;
                
                // 渲染图表
                renderDailyChart(data.daily || []);
                renderModelChart(data.byModel || []);
                renderCategoryChart(data.byCategory || []);
                loadLogs(1);
            } catch (e) {
                console.error('加载失败:', e);
            }
        }
        
        function formatNumber(num) {
            if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
            if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
            return num.toString();
        }
        
        function renderDailyChart(daily) {
            const container = document.getElementById('dailyChart');
            if (!daily.length) {
                container.innerHTML = '<div class="empty-state">暂无数据</div>';
                return;
            }
            
            const maxCount = Math.max(...daily.map(d => d.count || 0), 1);
            const bars = daily.map(d => {
                const height = Math.max((d.count / maxCount) * 100, 2);
                const date = new Date(d.date);
                const dayName = ['日','一','二','三','四','五','六'][date.getDay()];
                return \`
                    <div class="bar-item">
                        <div class="bar-value">\${d.count || 0}</div>
                        <div class="bar" style="height:\${height}%"></div>
                        <div class="bar-label">周\${dayName}</div>
                    </div>
                \`;
            }).join('');
            
            container.innerHTML = \`<div class="bar-chart">\${bars}</div>\`;
        }
        
        function renderModelChart(models) {
            const container = document.getElementById('modelChart');
            if (!models.length) {
                container.innerHTML = '<div class="empty-state">暂无数据</div>';
                return;
            }
            
            const total = models.reduce((sum, m) => sum + (m.count || 0), 0);
            const colors = ['#10b981', '#3b82f6', '#a855f7', '#f59e0b', '#ef4444', '#06b6d4', '#ec4899', '#84cc16'];
            
            const items = models.map((m, i) => {
                const percent = Math.round((m.count / total) * 100);
                // 直接显示完整模型名，不做任何省略
                const modelName = m.model || 'unknown';
                
                return \`
                    <div class="model-item">
                        <div class="model-bar" style="width:\${percent}%;background:\${colors[i % colors.length]}"></div>
                        <div class="model-info">
                            <span class="model-name" style="color:\${colors[i % colors.length]}">● \${modelName}</span>
                            <span class="model-count">\${m.count?.toLocaleString()} (\${percent}%)</span>
                        </div>
                    </div>
                \`;
            }).join('');
            
            container.innerHTML = \`<div class="model-list">\${items}</div>\`;
        }
        
        function renderCategoryChart(categories) {
            const container = document.getElementById('categoryChart');
            if (!categories.length) {
                container.innerHTML = '<div class="empty-state">暂无数据</div>';
                return;
            }
            
            const total = categories.reduce((sum, c) => sum + (c.count || 0), 0);
            
            // 分类颜色映射
            const categoryColors = {
                '编码': '#22c55e',
                '角色扮演': '#ec4899',
                '理科解题': '#3b82f6',
                '写作': '#f97316',
                '翻译': '#a855f7',
                '问答': '#14b8a6',
                '其他': '#71717a'
            };
            
            const categoryIcons = {
                '编码': '💻',
                '角色扮演': '🎭',
                '理科解题': '🧮',
                '写作': '✍️',
                '翻译': '🌐',
                '问答': '❓',
                '其他': '📦'
            };
            
            const items = categories.map(c => {
                const percent = Math.round(((c.count || 0) / total) * 100);
                const color = categoryColors[c.category] || '#71717a';
                const icon = categoryIcons[c.category] || '📦';
                return \`
                    <div class="model-item">
                        <div class="model-bar" style="width:\${percent}%;background:\${color}"></div>
                        <div class="model-info">
                            <span class="model-name" style="color:\${color}">\${icon} \${c.category || '未分类'}</span>
                            <span class="model-count">\${c.count?.toLocaleString()} (\${percent}%)</span>
                        </div>
                    </div>
                \`;
            }).join('');
            
            container.innerHTML = \`<div class="model-list">\${items}</div>\`;
        }
        
        async function renderLogs() {
            document.getElementById('pageContent').innerHTML = \`
                <div class="toolbar">
                    <input type="text" class="search-input" id="searchInput" placeholder="搜索对话内容..." style="flex:1">
                    <select class="search-input" id="categoryFilter" style="min-width:120px;background:var(--bg-tertiary)">
                        <option value="">全部分类</option>
                        <option value="编码">编码</option>
                        <option value="角色扮演">角色扮演</option>
                        <option value="理科解题">理科解题</option>
                        <option value="写作">写作</option>
                        <option value="翻译">翻译</option>
                        <option value="问答">问答</option>
                        <option value="其他">其他</option>
                    </select>
                    <input type="date" class="search-input" id="dateFilter" style="min-width:140px">
                    <button class="btn btn-primary" onclick="searchLogs()">搜索</button>
                </div>
                <div id="logsContent"></div>
            \`;
            loadLogs(1);
        }
        
        async function loadLogs(page) {
            currentPage = page;
            const search = document.getElementById('searchInput')?.value || '';
            const date = document.getElementById('dateFilter')?.value || '';
            const category = document.getElementById('categoryFilter')?.value || '';
            
            let url = '/admin/api/logs?page=' + page + '&limit=20';
            if (search) url += '&search=' + encodeURIComponent(search);
            if (date) url += '&date=' + date;
            if (category) url += '&category=' + encodeURIComponent(category);
            
            try {
                const data = await api(url);
                const logs = data.data || [];
                const pagination = data.pagination || {};
                
                if (logs.length === 0) {
                    document.getElementById('logsContent').innerHTML = \`
                        <div class="empty-state">暂无对话记录</div>
                    \`;
                    return;
                }
                
                document.getElementById('logsContent').innerHTML = \`
                    \${logs.map(l => \`
                        <div class="log-item" id="log-\${l.id}" onclick="toggleLog(\${l.id}, event)">
                            <div class="log-header">
                                <div class="log-preview">\${escapeHtml(l.input_text?.substring(0, 80) || '(空)')}...</div>
                                <div class="log-meta">
                                    <span>\${formatTime(l.timestamp)}</span>
                                    <span class="log-category \${l.category || '其他'}">\${l.category || '其他'}</span>
                                    <span class="log-ip">🌐 \${l.ip_address || '-'}</span>
                                    <span class="log-model">\${l.model || 'unknown'}</span>
                                </div>
                                <div class="log-tokens">🔤 \${(l.input_tokens||0)+(l.output_tokens||0)}</div>
                                <div class="log-status \${l.status==='success'?'success':'error'}"></div>
                                <div class="log-expand">▼</div>
                            </div>
                            <div class="log-detail">
                                <div class="detail-section">
                                    <div class="detail-label">👤 用户输入
                                        <button class="copy-btn" onclick="copyText('input-\${l.id}', event)">复制</button>
                                    </div>
                                    <div class="detail-text" id="input-\${l.id}">加载中...</div>
                                </div>
                                <div class="detail-section">
                                    <div class="detail-label">🤖 AI 回复
                                        <button class="copy-btn" onclick="copyText('output-\${l.id}', event)">复制</button>
                                    </div>
                                    <div class="detail-text" id="output-\${l.id}">加载中...</div>
                                </div>
                                <div class="detail-meta">
                                    <div>📅 <span>\${new Date(l.timestamp).toLocaleString()}</span></div>
                                    <div>🌐 <span>\${l.ip_address}</span></div>
                                    <div>📁 <span>\${l.category || '其他'}</span></div>
                                    <div>⏱️ <span>\${l.response_time_ms}ms</span></div>
                                    <div>🔤 <span>\${l.input_tokens||0} → \${l.output_tokens||0}</span></div>
                                </div>
                            </div>
                        </div>
                    \`).join('')}
                    <div class="pagination">
                        <button class="page-btn" onclick="loadLogs(\${pagination.page - 1})" \${pagination.page <= 1 ? 'disabled' : ''}>上一页</button>
                        <span class="page-info">第 \${pagination.page} / \${pagination.totalPages || 1} 页 · 共 \${pagination.total} 条</span>
                        <button class="page-btn" onclick="loadLogs(\${pagination.page + 1})" \${pagination.page >= pagination.totalPages ? 'disabled' : ''}>下一页</button>
                    </div>
                \`;
            } catch (e) {
                console.error('加载日志失败:', e);
            }
        }
        
        async function toggleLog(id, event) {
            if (event.target.classList.contains('copy-btn')) return;
            
            const item = document.getElementById('log-' + id);
            const isExpanded = item.classList.contains('expanded');
            
            document.querySelectorAll('.log-item.expanded').forEach(el => {
                if (el.id !== 'log-' + id) el.classList.remove('expanded');
            });
            
            if (isExpanded) {
                item.classList.remove('expanded');
            } else {
                item.classList.add('expanded');
                if (document.getElementById('input-' + id).textContent === '加载中...') {
                    try {
                        const log = await api('/admin/api/log/' + id);
                        // 处理输入文本，将图片 URL 转换为图片标签
                        const inputHtml = formatTextWithImages(log.input_text || '(空)');
                        const outputHtml = formatTextWithImages(log.output_text || '(空)');
                        document.getElementById('input-' + id).innerHTML = inputHtml;
                        document.getElementById('output-' + id).innerHTML = outputHtml;
                    } catch (e) {
                        document.getElementById('input-' + id).textContent = '加载失败';
                        document.getElementById('output-' + id).textContent = '加载失败';
                    }
                }
            }
        }
        
        // 格式化文本，将图片 URL 转换为图片标签
        function formatTextWithImages(text) {
            if (!text) return '(空)';
            // 转义 HTML
            let html = escapeHtml(text);
            // 匹配图片 URL（支持常见的图片格式和 /images/ 路径）
            const imgRegex = /(https?:\\/\\/[^\s<>"']+(?:\\.png|\\.jpg|\\.jpeg|\\.gif|\\.webp|\\/images\\/[^\s<>"']+))/gi;
            html = html.replace(imgRegex, (url) => {
                return \`<img src="\${url}" style="max-width:200px;max-height:150px;border-radius:8px;margin:8px 0;display:block;cursor:pointer" onclick="window.open('\${url}', '_blank')" title="点击查看大图">\`;
            });
            // 保留换行
            html = html.replace(/\\n/g, '<br>');
            return html;
        }
        
        async function copyText(id, event) {
            event.stopPropagation();
            const text = document.getElementById(id).textContent;
            await navigator.clipboard.writeText(text);
            showToast('已复制到剪贴板');
        }
        
        async function copyAllLogs() {
            try {
                const data = await api('/admin/api/logs?page=1&limit=1000');
                const text = data.data.map(l => \`
【时间】\${l.timestamp}
【IP】\${l.ip_address || '-'}
【模型】\${l.model}
【用户】\${l.input_text}
【AI】\${l.output_text}
---\`).join('\\n');
                
                await navigator.clipboard.writeText(text);
                showToast('已复制 ' + data.data.length + ' 条对话');
            } catch (e) {
                showToast('复制失败: ' + e.message);
            }
        }
        
        async function clearAllLogs() {
            if (!confirm('⚠️ 确定要删除所有对话记录吗？\\n此操作不可恢复！')) return;
            if (!confirm('🚨 再次确认：真的要删除所有记录吗？')) return;
            
            try {
                const res = await fetch('/admin/api/logs/clear', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    }
                });
                const data = await res.json();
                if (data.success) {
                    showToast('已清空所有对话记录');
                    loadLogs(1);
                } else {
                    showToast('删除失败: ' + (data.error || '未知错误'));
                }
            } catch (e) {
                showToast('删除失败: ' + e.message);
            }
        }
        
        async function exportLogs() {
            const link = document.createElement('a');
            link.href = '/admin/api/export?format=json';
            link.download = 'chat-logs.json';
            
            // 添加授权头需要通过 fetch
            try {
                const res = await fetch('/admin/api/export?format=json', {
                    headers: { 'Authorization': 'Bearer ' + token }
                });
                const blob = await res.blob();
                const url = URL.createObjectURL(blob);
                link.href = url;
                link.click();
                URL.revokeObjectURL(url);
                showToast('导出成功');
            } catch (e) {
                showToast('导出失败: ' + e.message);
            }
        }
        
        function searchLogs() {
            loadLogs(1);
        }
        
        async function renderSecurity() {
            // 使用当前保存的 tab 状态，默认为 blacklist
            const activeTab = currentSecurityTab || 'blacklist';
            document.getElementById('pageContent').innerHTML = \`
                <div class="tabs" id="securityTabs">
                    <button class="tab" data-tab="blacklist" onclick="switchSecurityTab('blacklist')">🚫 IP黑名单</button>
                    <button class="tab" data-tab="ipLimits" onclick="switchSecurityTab('ipLimits')">⏱️ 单IP限速</button>
                    <button class="tab" data-tab="sensitive" onclick="switchSecurityTab('sensitive')">📝 敏感词</button>
                    <button class="tab" data-tab="categories" onclick="switchSecurityTab('categories')">🏷️ 分类规则</button>
                </div>
                <div id="securityContent"></div>
            \`;
            // 加载内容（会自动更新 tab 状态）
            loadSecurityTabContent(activeTab);
        }
        
        // 记录当前标签页（全局变量，不会被重置）
        let currentSecurityTab = 'blacklist';
        
        function switchSecurityTab(tab) {
            loadSecurityTabContent(tab);
        }
        
        async function loadSecurityTabContent(tab) {
            // 保存当前 tab
            currentSecurityTab = tab;
            
            // 先更新 tab 状态
            updateSecurityTabState(tab);
            
            // 渲染内容
            const container = document.getElementById('securityContent');
            if (!container) return;
            
            // 显示加载中
            container.innerHTML = '<div class="empty-state">加载中...</div>';
            
            try {
                if (tab === 'blacklist') {
                    const blacklist = await api('/admin/api/blacklist');
                    container.innerHTML = \`
                        <div class="settings-section">
                            <div class="settings-title">IP 黑名单</div>
                            <div class="toolbar" style="margin-bottom:16px">
                                <button class="btn btn-primary" onclick="showAddIP()">+ 添加IP</button>
                            </div>
                            <div id="blacklistContent">
                                \${blacklist.length ? blacklist.map(item => \`
                                    <div class="security-item">
                                        <div>
                                            <span class="ip-badge">\${item.ip_address}</span>
                                            <span style="color:var(--text-secondary);font-size:13px;margin-left:12px;">\${item.reason || '无原因'} · \${new Date(item.created_at).toLocaleString()}</span>
                                        </div>
                                        <button class="btn btn-secondary" onclick="unbanIP('\${item.ip_address}')">解封</button>
                                    </div>
                                \`).join('') : '<div class="empty-state">暂无封禁 IP</div>'}
                            </div>
                        </div>
                    \`;
                } else if (tab === 'ipLimits') {
                    const ipLimits = await api('/admin/api/ip-limits');
                    container.innerHTML = \`
                        <div class="settings-section">
                            <div class="settings-title">单IP速率限制</div>
                            <div class="toolbar" style="margin-bottom:16px">
                                <button class="btn btn-primary" onclick="showAddIPLimit()">+ 添加限制</button>
                            </div>
                            <div id="ipLimitsContent">
                                \${ipLimits.length ? ipLimits.map(item => \`
                                    <div class="security-item">
                                        <div>
                                            <span class="ip-badge">\${item.ip_address}</span>
                                            <span style="color:var(--accent);font-weight:600;margin-left:12px;">\${item.rate_limit} 次/分钟</span>
                                            <span style="color:var(--text-secondary);font-size:13px;margin-left:12px;">\${item.reason || ''}</span>
                                        </div>
                                        <button class="btn btn-secondary" onclick="removeIPLimit('\${item.ip_address}')">删除</button>
                                    </div>
                                \`).join('') : '<div class="empty-state">暂无单独限制，使用全局设置</div>'}
                            </div>
                        </div>
                    \`;
            } else if (tab === 'sensitive') {
                    const words = await api('/admin/api/sensitive-words');
                    container.innerHTML = \`
                        <div class="settings-section">
                            <div class="settings-title">敏感词管理</div>
                            <div class="toolbar" style="margin-bottom:16px;flex-wrap:wrap;gap:8px">
                                <button class="btn btn-primary" onclick="showAddWord()">+ 添加敏感词</button>
                                <button class="btn btn-secondary" onclick="showImportWords()">批量导入</button>
                            </div>
                            <div style="margin-bottom:12px;color:var(--text-secondary);font-size:13px">
                                <span style="margin-right:16px">🔴 block = 拦截请求</span>
                                <span>🟡 replace = 替换为*号（暂未实现）</span>
                            </div>
                            <div id="sensitiveContent" style="max-height:500px;overflow-y:auto">
                                \${words.length ? words.map(item => \`
                                    <div class="security-item" style="padding:8px 12px">
                                        <div>
                                            <span style="font-weight:500">\${item.word}</span>
                                            <span style="color:\${item.action === 'block' ? 'var(--danger)' : 'var(--warning)'};font-size:12px;margin-left:8px;padding:2px 6px;background:rgba(255,255,255,0.1);border-radius:4px">\${item.action}</span>
                                        </div>
                                        <button class="btn btn-secondary" style="padding:4px 12px;font-size:13px" onclick="removeWord(\${item.id})">删除</button>
                                    </div>
                                \`).join('') : '<div class="empty-state">暂无敏感词</div>'}
                            </div>
                        </div>
                    \`;
                } else if (tab === 'categories') {
                    const rules = await api('/admin/api/category-rules');
                    // 按分类分组
                    const grouped = {};
                    rules.forEach(r => {
                        if (!grouped[r.category]) grouped[r.category] = [];
                        grouped[r.category].push(r);
                    });
                    
                    container.innerHTML = \`
                        <div class="settings-section">
                            <div class="settings-title">对话分类规则</div>
                            <div style="margin-bottom:16px;color:var(--text-secondary);font-size:13px">
                                根据关键词自动分类对话。点击 × 删除规则。
                            </div>
                            <div class="toolbar" style="margin-bottom:16px;flex-wrap:wrap;gap:8px">
                                <button class="btn btn-primary" onclick="showAddCategoryRule()">+ 添加规则</button>
                                <button class="btn btn-secondary" onclick="showImportCategoryRules()">批量导入</button>
                                <button class="btn btn-secondary" onclick="resetCategoryRules()" style="color:var(--warning)">重置默认</button>
                            </div>
                            <div id="categoryContent">
                                \${Object.keys(grouped).length ? Object.entries(grouped).map(([cat, items]) => \`
                                    <div style="margin-bottom:20px">
                                        <div style="font-weight:600;margin-bottom:10px;color:var(--accent);font-size:15px">📁 \${cat} <span style="color:var(--text-muted);font-weight:400;font-size:13px">(\${items.length}个关键词)</span></div>
                                        <div style="display:flex;flex-wrap:wrap;gap:8px">
                                            \${items.map(item => \`
                                                <span style="display:inline-flex;align-items:center;gap:6px;background:var(--bg-tertiary);padding:6px 12px;border-radius:8px;font-size:13px;border:1px solid var(--border-light)">
                                                    \${item.keyword}
                                                    <button onclick="event.stopPropagation();removeCategoryRule(\${item.id}, '\${item.category}', '\${item.keyword.replace(/'/g, "\\\\'")}')" style="background:none;border:none;color:var(--danger);cursor:pointer;font-size:16px;line-height:1" title="删除">×</button>
                                                </span>
                                            \`).join('')}
                                        </div>
                                    </div>
                                \`).join('') : '<div class="empty-state">暂无分类规则，点击「重置默认」恢复</div>'}
                            </div>
                        </div>
                    \`;
                }
            } catch (e) {
                console.error('Load security tab error:', e);
                container.innerHTML = '<div class="empty-state" style="color:var(--danger)">加载失败: ' + e.message + '</div>';
            }
        }
        
        // 更新 tab 高亮状态
        function updateSecurityTabState(activeTab) {
            const tabs = document.querySelectorAll('#securityTabs .tab');
            if (tabs && tabs.length > 0) {
                tabs.forEach(t => {
                    if (t.dataset.tab === activeTab) {
                        t.classList.add('active');
                    } else {
                        t.classList.remove('active');
                    }
                });
            }
        }
        
        // 单IP速率限制
        function showAddIPLimit() {
            const ip = prompt('输入 IP 地址:');
            if (!ip) return;
            const limit = prompt('每分钟请求限制:', '10');
            if (!limit) return;
            const reason = prompt('原因（可选）:') || '';
            addIPLimit(ip, parseInt(limit), reason);
        }
        
        async function addIPLimit(ip, limit, reason) {
            try {
                await fetch('/admin/api/ip-limits/add', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ ip, limit, reason })
                });
                showToast('已设置 ' + ip + ' 限制为 ' + limit + '/分钟');
                loadSecurityTabContent('ipLimits');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function removeIPLimit(ip) {
            if (!confirm('确定删除 ' + ip + ' 的单独限制？')) return;
            try {
                await fetch('/admin/api/ip-limits/remove', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ ip })
                });
                showToast('已删除');
                loadSecurityTabContent('ipLimits');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        // 敏感词管理
        function showAddWord() {
            const word = prompt('输入敏感词:');
            if (!word) return;
            const action = confirm('选择处理方式:\\n确定 = 拦截(block)\\n取消 = 替换(replace)') ? 'block' : 'replace';
            addWord(word, action);
        }
        
        async function addWord(word, action) {
            try {
                await fetch('/admin/api/sensitive-words/add', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ word, action })
                });
                showToast('已添加: ' + word);
                loadSecurityTabContent('sensitive');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function removeWord(id) {
            try {
                await fetch('/admin/api/sensitive-words/remove', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ id })
                });
                showToast('已删除');
                loadSecurityTabContent('sensitive');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        function showImportWords() {
            const text = prompt('粘贴敏感词列表（每行一个）:');
            if (!text) return;
            const words = text.split(/\\n/).filter(w => w.trim());
            if (words.length === 0) return;
            const action = confirm('选择处理方式:\\n确定 = 拦截(block)\\n取消 = 替换(replace)') ? 'block' : 'replace';
            importWords(words, action);
        }
        
        async function importWords(words, action) {
            try {
                const res = await fetch('/admin/api/sensitive-words/import', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ words, action })
                });
                const data = await res.json();
                showToast('已导入 ' + data.count + ' 个敏感词');
                loadSecurityTabContent('sensitive');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        function showAddIP() {
            const ip = prompt('输入要封禁的 IP 地址:');
            const reason = prompt('封禁原因（可选）:') || '';
            if (ip) banIP(ip, reason);
        }
        
        async function banIP(ip, reason) {
            try {
                await fetch('/admin/api/blacklist/add', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ ip, reason })
                });
                showToast('已封禁 ' + ip);
                loadSecurityTabContent('blacklist');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function unbanIP(ip) {
            try {
                await fetch('/admin/api/blacklist/remove', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ ip })
                });
                showToast('已解封 ' + ip);
                loadSecurityTabContent('blacklist');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        // 分类规则管理
        function showAddCategoryRule() {
            const category = prompt('分类名称（如：编码、写作、翻译）:');
            if (!category) return;
            const keyword = prompt('匹配关键词:');
            if (!keyword) return;
            addCategoryRule(category, keyword);
        }
        
        async function addCategoryRule(category, keyword) {
            try {
                const res = await fetch('/admin/api/category-rules/add', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ category, keyword })
                });
                const data = await res.json();
                if (data.success) {
                    showToast('已添加规则');
                    loadSecurityTabContent('categories');
                } else {
                    showToast(data.error || '添加失败');
                }
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function removeCategoryRule(id, category, keyword) {
            try {
                await fetch('/admin/api/category-rules/remove', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ id, category, keyword })
                });
                showToast('已删除: ' + keyword);
                loadSecurityTabContent('categories');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        function showImportCategoryRules() {
            const category = prompt('分类名称:');
            if (!category) return;
            const text = prompt('粘贴关键词列表（每行一个或用逗号分隔）:');
            if (!text) return;
            const keywords = text.split(/[\\n,]/).map(k => k.trim()).filter(k => k);
            if (keywords.length === 0) return;
            importCategoryRules(category, keywords);
        }
        
        async function importCategoryRules(category, keywords) {
            try {
                const res = await fetch('/admin/api/category-rules/import', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    },
                    body: JSON.stringify({ category, keywords })
                });
                const data = await res.json();
                showToast('已导入 ' + data.count + ' 个关键词');
                loadSecurityTabContent('categories');
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function resetCategoryRules() {
            if (!confirm('确定重置为默认分类规则？当前规则将被清空。')) return;
            try {
                const res = await fetch('/admin/api/category-rules/reset', {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': 'Bearer ' + token 
                    }
                });
                const data = await res.json();
                if (data.success) {
                    showToast('已重置为默认规则，共 ' + data.count + ' 条');
                    loadSecurityTabContent('categories');
                } else {
                    showToast('重置失败');
                }
            } catch (e) {
                showToast('操作失败');
            }
        }
        
        async function renderSettings() {
            try {
                const settings = await api('/admin/api/settings');
                const config = await api('/admin/api/config');
                
                // 当前模型映射（默认为空）
                let currentMapping = {};
                if (settings.modelMapping) {
                    try {
                        currentMapping = JSON.parse(settings.modelMapping);
                    } catch (e) {}
                }
                
                const html = \`
                    <div class="settings-section">
                        <div class="settings-title">⚙️ 系统设置</div>
                        
                        <div class="setting-item">
                            <div class="setting-label">速率限制</div>
                            <div class="setting-control">
                                <label class="toggle-switch">
                                    <input type="checkbox" id="rateLimitDisabled" \${settings.rateLimitDisabled ? 'checked' : ''}>
                                    <span class="toggle-slider"></span>
                                </label>
                                <span class="setting-hint">\${settings.rateLimitDisabled ? '已关闭' : '已开启'}</span>
                            </div>
                        </div>
                        
                        <div class="setting-item" id="rateLimitRow" \${settings.rateLimitDisabled ? 'style="opacity:0.5"' : ''}>
                            <div class="setting-label">每分钟请求数</div>
                            <div class="setting-control">
                                <input type="number" id="rateLimit" value="\${settings.rateLimit || 60}" min="1" max="1000" class="setting-input">
                                <span class="setting-hint">次/分钟</span>
                            </div>
                        </div>
                        
                        <div class="setting-item">
                            <div class="setting-label">允许的模型</div>
                            <div class="setting-control">
                                <input type="text" id="allowedModels" value="\${settings.allowedModels || ''}" placeholder="留空=允许所有，多个用逗号分隔" class="setting-input" style="width:300px">
                            </div>
                            <div class="setting-hint">例如: claude-opus, claude-sonnet</div>
                        </div>
                        
                        <div class="setting-item">
                            <div class="setting-label">模型映射 (JSON)</div>
                            <div class="setting-control" style="flex-direction:column;align-items:flex-start">
                                <textarea id="modelMapping" class="setting-input" style="width:100%;height:150px;font-family:monospace;font-size:12px">\${JSON.stringify(currentMapping, null, 2)}</textarea>
                            </div>
                            <div class="setting-hint">用户请求模型 → 上游实际模型，留空使用默认</div>
                        </div>
                        
                        <div class="setting-item">
                            <div class="setting-label">上游 API (覆盖)</div>
                            <div class="setting-control">
                                <input type="text" id="upstreamOverride" value="\${settings.upstreamOverride || ''}" placeholder="留空使用默认" class="setting-input" style="width:300px">
                            </div>
                            <div class="setting-hint">默认: \${config.upstream}</div>
                        </div>
                        
                        <div class="setting-actions">
                            <button class="btn btn-primary" onclick="saveSettings()">💾 保存设置</button>
                            <button class="btn btn-secondary" onclick="resetSettings()">🔄 重置</button>
                        </div>
                    </div>
                    
                    <div class="settings-section" style="margin-top:20px">
                        <div class="settings-title">📋 当前配置（只读）</div>
                        <div class="settings-row"><span class="settings-label">默认上游</span>
                            <span class="settings-value">\${config.upstream}</span></div>
                        <div class="settings-row"><span class="settings-label">API Key</span>
                            <span class="settings-value">\${config.hasApiKey ? '✅ 已配置' : '❌ 未配置'}</span></div>
                    </div>
                \`;
                
                document.getElementById('pageContent').innerHTML = html;
                
                // 绑定开关事件
                document.getElementById('rateLimitDisabled').addEventListener('change', function() {
                    const row = document.getElementById('rateLimitRow');
                    row.style.opacity = this.checked ? '0.5' : '1';
                    row.querySelector('input').disabled = this.checked;
                });
            } catch (e) {
                console.error('加载失败:', e);
                document.getElementById('pageContent').innerHTML = '<div class="error">加载设置失败</div>';
            }
        }
        
        async function saveSettings() {
            try {
                // 验证模型映射 JSON
                let modelMapping = '{}';
                const mappingText = document.getElementById('modelMapping')?.value?.trim();
                if (mappingText) {
                    try {
                        JSON.parse(mappingText);
                        modelMapping = mappingText;
                    } catch (e) {
                        showToast('❌ 模型映射 JSON 格式错误');
                        return;
                    }
                }
                
                const settings = {
                    rateLimitDisabled: document.getElementById('rateLimitDisabled').checked,
                    rateLimit: parseInt(document.getElementById('rateLimit').value) || 60,
                    allowedModels: document.getElementById('allowedModels').value.trim(),
                    upstreamOverride: document.getElementById('upstreamOverride').value.trim(),
                    modelMapping: modelMapping
                };
                
                const result = await api('/admin/api/settings', {
                    method: 'POST',
                    body: JSON.stringify(settings)
                });
                
                if (result.success) {
                    showToast('✅ 设置已保存');
                    renderSettings();
                } else {
                    showToast('❌ 保存失败');
                }
            } catch (e) {
                showToast('❌ 保存失败: ' + e.message);
            }
        }
        
        async function resetSettings() {
            if (!confirm('确定要重置所有设置吗？')) return;
            
            document.getElementById('rateLimitDisabled').checked = false;
            document.getElementById('rateLimit').value = 60;
            document.getElementById('allowedModels').value = '';
            document.getElementById('upstreamOverride').value = '';
            document.getElementById('modelMapping').value = '{}';
            
            await saveSettings();
        }
        
        function refreshPage() {
            const activeNav = document.querySelector('.nav-item.active');
            if (activeNav) showPage(activeNav.dataset.page);
        }
        
        function formatTime(ts) {
            if (!ts) return '';
            const d = new Date(ts);
            return d.toLocaleDateString() + ' ' + d.toLocaleTimeString().substring(0, 5);
        }
        
        function escapeHtml(text) {
            if (!text) return '';
            return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        }
        
        function showToast(message) {
            const toast = document.getElementById('toast');
            toast.textContent = message;
            toast.classList.add('show');
            setTimeout(() => toast.classList.remove('show'), 3000);
        }
        
        // 键盘事件
        document.getElementById('password').addEventListener('keypress', e => {
            if (e.key === 'Enter') login();
        });
    </script>
</body>
</html>`;
}
