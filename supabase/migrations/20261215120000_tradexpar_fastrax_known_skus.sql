-- Alta automática de productos NUEVOS de Fastrax.
--
-- Guarda cada SKU que Fastrax tuvo alguna vez en su catálogo. La primera
-- corrida de la sincronización (tabla vacía) solo carga lo que Fastrax tiene en
-- ese momento, sin importarlo: es el punto de partida. Desde ahí, un SKU que
-- aparece y no está en esta tabla es nuevo y se importa solo al catálogo.
-- Un producto que el admin borró del catálogo no vuelve a entrar (ya figura acá).
create table if not exists tradexpar.fastrax_known_skus (
  sku              text primary key,
  first_seen_at    timestamptz not null default now(),
  -- null = estaba en el catálogo de Fastrax al arrancar (no se importa).
  auto_import_at   timestamptz,
  auto_import_ok   boolean,
  auto_import_error text,
  auto_import_attempts int not null default 0
);

comment on table tradexpar.fastrax_known_skus is
  'SKU de Fastrax ya vistos por la sincronización; los que aparecen después del punto de partida se importan solos.';

-- Solo la sincronización (service_role) la usa.
revoke all on tradexpar.fastrax_known_skus from anon, authenticated;
grant select, insert, update, delete on tradexpar.fastrax_known_skus to service_role;
