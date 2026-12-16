-- ClickSaver 0013: Starter $19, Growth $49, Premium $149 (plan ids stay trial/starter/pro/agency). Safe to run more than once.
update public.plans set name='Free trial', price=null, billing_interval='14 days',
  blurb='Try the whole loop free for 14 days. No card needed.',
  limits='{"brands":1,"channels":3,"posts":30,"ai":40,"images":5,"seats":1,"storage":1000000000,"white_label":false,"autopilot":true,"client_links":true,"history_days":30}'
  where id='trial';
update public.plans set name='Starter', price=19, billing_interval='month',
  blurb='One business posting on its own.',
  limits='{"brands":1,"channels":4,"posts":60,"ai":100,"images":15,"seats":1,"storage":5000000000,"white_label":false,"autopilot":false,"client_links":false,"history_days":30}'
  where id='starter';
update public.plans set name='Growth', price=49, billing_interval='month',
  blurb='Autopilot and approvals for a growing business or small team.',
  limits='{"brands":3,"channels":12,"posts":300,"ai":500,"images":60,"seats":3,"storage":25000000000,"white_label":false,"autopilot":true,"client_links":true,"history_days":365}'
  where id='pro';
update public.plans set name='Premium', price=149, billing_interval='month',
  blurb='Agencies and multi-location brands, with white-label client pages.',
  limits='{"brands":15,"channels":60,"posts":1500,"ai":2000,"images":250,"seats":10,"storage":100000000000,"white_label":true,"autopilot":true,"client_links":true,"history_days":0}'
  where id='agency';
select id, name, price, limits->>'posts' posts, limits->>'ai' ai from public.plans order by sort;
