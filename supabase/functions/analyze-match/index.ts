import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({ error: "POST requests only" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const openaiKey = Deno.env.get("OPENAI_API_KEY")!;

    if (!supabaseUrl || !anonKey || !serviceKey || !openaiKey) {
      return reply({ error: "Function secrets are missing" }, 500);
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return reply({ error: "Please log in first" }, 401);
    }

    const token = authHeader.replace("Bearer ", "");

    const authClient = createClient(supabaseUrl, anonKey);
    const { data: userData, error: authError } =
      await authClient.auth.getUser(token);

    if (authError || !userData.user) {
      return reply({ error: "Invalid session. Please log in again." }, 401);
    }

    const userId = userData.user.id;

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false },
    });

    const form = await req.formData();
    const image = form.get("image");
    const fixtureName = String(form.get("fixture_name") || "Football match");

    if (!(image instanceof File)) {
      return reply({ error: "Please upload a match screenshot" }, 400);
    }

    if (image.type !== "image/jpeg") {
      return reply({ error: "Please upload a JPEG image" }, 400);
    }

    if (image.size > 10 * 1024 * 1024) {
      return reply({ error: "Image must be under 10 MB" }, 400);
    }

    const { data: entitlement, error: entitlementError } = await admin
      .from("entitlements")
      .select("id, credits_remaining, status, expires_at")
      .eq("user_id", userId)
      .eq("status", "active")
      .gt("credits_remaining", 0)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (entitlementError) throw entitlementError;

    if (!entitlement) {
      return reply({ error: "You have no active match credits" }, 403);
    }

    if (
      entitlement.expires_at &&
      new Date(entitlement.expires_at).getTime() <= Date.now()
    ) {
      return reply({ error: "Your package has expired" }, 403);
    }

    const bytes = new Uint8Array(await image.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const base64 = btoa(binary);

    const aiResponse = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [
            {
              role: "system",
              content:
                "You are a football match analysis assistant. Read the uploaded screenshot carefully. Identify the teams and available match information. Explain form, statistics, possible outcomes, risks and uncertainty. Never promise a guaranteed result. If information is unreadable, say so.",
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Analyze this football screenshot. Match: ${fixtureName}. Give a clear, structured analysis.`,
                },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:image/jpeg;base64,${base64}`,
                  },
                },
              ],
            },
          ],
          max_tokens: 1200,
        }),
      },
    );

    const aiData = await aiResponse.json();

    if (!aiResponse.ok) {
      return reply({
        error: aiData.error?.message || "AI analysis failed",
      }, 502);
    }

    const analysisText =
      aiData.choices?.[0]?.message?.content;

    if (!analysisText) {
      return reply({ error: "The AI returned no analysis" }, 502);
    }

    const filePath =
      `${userId}/${crypto.randomUUID()}.jpg`;

    const { error: uploadError } = await admin.storage
      .from("match-screenshots")
      .upload(filePath, bytes, {
        contentType: "image/jpeg",
        upsert: false,
      });

    if (uploadError) throw uploadError;

    // Recheck the entitlement before deducting a credit.
    const { data: current, error: currentError } = await admin
      .from("entitlements")
      .select("id, credits_remaining, status, expires_at")
      .eq("id", entitlement.id)
      .eq("user_id", userId)
      .eq("status", "active")
      .gt("credits_remaining", 0)
      .maybeSingle();

    if (
      currentError ||
      !current ||
      (current.expires_at &&
        new Date(current.expires_at).getTime() <= Date.now())
    ) {
      await admin.storage.from("match-screenshots").remove([filePath]);
      return reply({ error: "Your match credits are no longer available" }, 403);
    }

    // Compare-and-set prevents two requests using the same last credit.
    const { data: updated, error: updateError } = await admin
      .from("entitlements")
      .update({
        credits_remaining: current.credits_remaining - 1,
      })
      .eq("id", current.id)
      .eq("credits_remaining", current.credits_remaining)
      .eq("status", "active")
      .gt("credits_remaining", 0)
      .select("id")
      .maybeSingle();

    if (updateError || !updated) {
      await admin.storage.from("match-screenshots").remove([filePath]);
      return reply({ error: "Credit could not be deducted. Please try again." }, 409);
    }

    const { data: saved, error: saveError } = await admin
      .from("match_analyses")
      .insert({
        user_id: userId,
        entitlement_id: current.id,
        fixture_name: fixtureName,
        analysis_result: {
          analysis: analysisText,
          screenshot_path: filePath,
          model: "gpt-4o-mini",
        },
      })
      .select()
      .single();

    if (saveError) {
      // Restore the credit if saving the analysis fails.
      await admin
        .from("entitlements")
        .update({
          credits_remaining: current.credits_remaining,
        })
        .eq("id", current.id)
        .eq("credits_remaining", current.credits_remaining - 1);

      await admin.storage.from("match-screenshots").remove([filePath]);
      throw saveError;
    }

    return reply({
      success: true,
      message: "Match analysis completed",
      analysis: analysisText,
      credits_remaining: current.credits_remaining - 1,
      result: saved,
    });
  } catch (error) {
    console.error("Analysis error:", error);
    return reply({
      error: error instanceof Error ? error.message : "Unexpected error",
    }, 500);
  }
});