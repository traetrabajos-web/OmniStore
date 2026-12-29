-- ==============================================================================
-- OmniStore - Endurecimiento de permisos en Supabase / PostgreSQL
-- Se aplica con: npm run security:db   (o pegándolo en el SQL Editor)
-- Se puede ejecutar varias veces sin problema.
--
-- La "anon key" de Supabase es pública. Con las políticas anteriores
-- (USING true) cualquiera podía leer y modificar todas las tablas, incluidas
-- las contraseñas. Desde ahora solo el servidor (server/db-api.js) accede a
-- los datos; el público únicamente puede leer el catálogo.
-- ==============================================================================

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS permissions JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
DECLARE
    r record;
BEGIN
    -- 1. RLS activo en todas las tablas y fuera todas las políticas anteriores
    FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tablename);
    END LOOP;
    FOR r IN SELECT policyname, tablename FROM pg_policies WHERE schemaname = 'public' LOOP
        EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
    END LOOP;

    -- 2. Los roles públicos de Supabase pierden todo acceso directo
    FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated') LOOP
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r.rolname);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r.rolname);
        EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r.rolname);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r.rolname);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r.rolname);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r.rolname);
        -- 3. Excepción: lectura del catálogo publicado, sin el precio de costo
        EXECUTE format('GRANT SELECT (id, name, sku, category_slug, category_label, brand, price, original_price,
            discount_percent, stock, status, rating, reviews_count, badge_text, image, images, colors, sizes,
            description, tags) ON public.products TO %I', r.rolname);
        EXECUTE format('CREATE POLICY %I ON public.products FOR SELECT TO %I USING (status = ''published'')',
            'Catalogo publicado ' || r.rolname, r.rolname);
    END LOOP;

    -- 4. Usuarios y pedidos dejan de emitirse por Realtime
    FOR r IN SELECT tablename FROM pg_publication_tables
             WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename <> 'products' LOOP
        EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', r.tablename);
    END LOOP;
END $$;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

-- 5. Cupones que la tienda ofrece y que solo existían en el navegador
INSERT INTO public.coupons (code, discount_type, discount_value, min_order_amount, max_uses, used_count, is_active, description)
VALUES
('OMNI10', 'percentage', 10, 0, 1000, 0, TRUE, '10% de descuento especial OmniStore Cartagena'),
('RECUPERA10', 'percentage', 10, 0, 1000, 0, TRUE, '10% de recuperación por WhatsApp'),
('CARTAGENA15', 'percentage', 15, 0, 1000, 0, TRUE, '15% bono exclusivo Cartagena'),
('CARTAGENA20', 'percentage', 20, 0, 1000, 0, TRUE, '20% especial Cartagena de Indias'),
('OMNIPRO', 'percentage', 20, 0, 1000, 0, TRUE, '20% súper venta OmniStore'),
('BIENVENIDO50K', 'fixed', 50000, 0, 1000, 0, TRUE, '$ 50.000 COP de bienvenida'),
('BIENVENIDO10', 'fixed', 50000, 0, 1000, 0, TRUE, '$ 50.000 COP bono de bienvenida'),
('ENVIOGRATIS', 'free_shipping', 0, 0, 1000, 0, TRUE, 'Envío gratis en Cartagena'),
('SUPERENVIO', 'free_shipping', 0, 0, 1000, 0, TRUE, 'Envío gratis inmediato')
ON CONFLICT (code) DO NOTHING;
