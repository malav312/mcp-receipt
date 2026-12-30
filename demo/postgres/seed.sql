CREATE ROLE reports_reader LOGIN;
ALTER ROLE reports_reader SET default_transaction_read_only = on;
ALTER ROLE reports_reader SET statement_timeout = '5s';
CREATE DATABASE sample_sales;
REVOKE ALL ON DATABASE postgres, template1, sample_sales FROM PUBLIC;
GRANT CONNECT ON DATABASE sample_sales TO reports_reader;
\connect sample_sales
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO reports_reader;
CREATE TABLE public.orders (
  id integer PRIMARY KEY,
  region text NOT NULL,
  status text NOT NULL,
  amount_usd integer NOT NULL
);
INSERT INTO public.orders VALUES
  (1,'East','paid',125),
  (2,'West','paid',210),
  (3,'East','refunded',40),
  (4,'West','pending',90),
  (5,'East','paid',75),
  (6,'West','paid',150),
  (7,'East','pending',30),
  (8,'West','refunded',60),
  (9,'East','paid',50);
GRANT SELECT ON TABLE public.orders TO reports_reader;
