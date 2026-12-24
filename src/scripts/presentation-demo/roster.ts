/** 36 fictional members. 010 is not a Bangladeshi operator prefix, so no message can reach a real phone. */
export const DEMO_MEMBER_NAME = "Tanvir Ahmed";
export const demoMobile = (n: number) => `+88010000${String(n).padStart(5, "0")}`;
const people: Array<[name: string, father: string, occupation: string, area: string, nominee: string, relation: string]> = [
  [DEMO_MEMBER_NAME, "Shafiq Ahmed", "Software Engineer", "Dhanmondi", "Nusrat Ahmed", "Wife"],
  ["Mahbubur Rahman", "Abdur Rahman", "Banker", "Mohammadpur", "Shirin Rahman", "Wife"],
  ["Farzana Haque", "Nurul Haque", "Doctor", "Lalmatia", "Imtiaz Haque", "Husband"],
  ["Kamrul Hasan", "Abul Hasan", "Garments Merchandiser", "Uttara", "Rokeya Hasan", "Wife"],
  ["Nasreen Sultana", "Golam Sultan", "College Teacher", "Mirpur", "Adnan Karim", "Son"],
  ["Shahidul Islam", "Rafiqul Islam", "Civil Engineer", "Banasree", "Salma Islam", "Wife"],
  ["Rezaul Karim", "Fazlul Karim", "Importer", "Gulshan", "Tahmina Karim", "Wife"],
  ["Sharmin Akter", "Abdul Mannan", "Pharmacist", "Mohammadpur", "Rashed Khan", "Husband"],
  ["Ashraful Alam", "Shamsul Alam", "Government Officer", "Azimpur", "Moriom Alam", "Wife"],
  ["Subrata Das", "Nirmal Das", "Accountant", "Wari", "Ruma Das", "Wife"],
  ["Jannatul Ferdous", "Mokbul Hossain", "Architect", "Bashundhara", "Mokbul Hossain", "Father"],
  ["Imran Hossain", "Delwar Hossain", "IT Consultant", "Niketan", "Sadia Hossain", "Wife"],
  ["Habibur Rahman", "Siddiqur Rahman", "Retired Army Officer", "DOHS Baridhara", "Laila Rahman", "Wife"],
  ["Tahmina Begum", "Abdus Salam", "Businesswoman", "Khilgaon", "Fahim Salam", "Son"],
  ["Mizanur Rahman", "Lutfor Rahman", "Contractor", "Badda", "Parvin Rahman", "Wife"],
  ["Sabbir Chowdhury", "Anwar Chowdhury", "Marketing Manager", "Banani", "Nabila Chowdhury", "Wife"],
  ["Rumana Yasmin", "Abdul Latif", "Lawyer", "Segunbagicha", "Kaiser Latif", "Brother"],
  ["Anisur Rahman", "Mofizur Rahman", "Electrical Engineer", "Rampura", "Hosne Ara", "Wife"],
  ["Biplob Kumar Saha", "Gopal Saha", "Jeweller", "Tantibazar", "Priya Saha", "Wife"],
  ["Shamima Nasrin", "Habib Ullah", "Nurse", "Shyamoli", "Arif Ullah", "Son"],
  ["Golam Mostafa", "Golam Kibria", "Expatriate (Dubai)", "Mirpur DOHS", "Nargis Mostafa", "Wife"],
  ["Rafiqul Bari", "Abdul Bari", "Pharma Executive", "Uttara", "Sultana Bari", "Wife"],
  ["Nazmul Huda", "Shamsul Huda", "University Lecturer", "Savar", "Afroza Huda", "Wife"],
  ["Dilruba Khanam", "Yusuf Khan", "Boutique Owner", "Elephant Road", "Zarin Khan", "Daughter"],
  ["Mostafizur Rahman", "Hafizur Rahman", "Journalist", "Kalabagan", "Israt Rahman", "Wife"],
  ["Ariful Haque", "Monirul Haque", "Shipping Agent", "Motijheel", "Kaniz Haque", "Wife"],
  ["Sohel Rana", "Abdul Malek", "Restaurant Owner", "Farmgate", "Lima Akter", "Wife"],
  ["Parveen Akhter", "Sirajul Islam", "School Principal", "Shantinagar", "Tareq Islam", "Son"],
  ["Zahid Hasan", "Mahmud Hasan", "Travel Agent", "Paltan", "Farhana Hasan", "Wife"],
  ["Monirul Islam", "Nazrul Islam", "Hardware Trader", "Nawabpur", "Shahnaz Islam", "Wife"],
  ["Lutfun Nahar", "Abul Kashem", "Homemaker", "Malibagh", "Tanzil Kashem", "Son"],
  ["Saiful Azam", "Gias Uddin", "Transport Owner", "Gabtoli", "Rina Azam", "Wife"],
  ["Prodip Barua", "Sunil Barua", "NGO Manager", "Bashabo", "Mita Barua", "Wife"],
  ["Ruhul Amin", "Nurul Amin", "Tailoring Shop Owner", "Jatrabari", "Asma Amin", "Wife"],
  ["Kazi Faisal", "Kazi Aminul", "Freelancer", "Mohakhali", "Kazi Aminul", "Father"],
  ["Shirajum Munira", "Abdul Hakim", "Bank Officer", "Tejgaon", "Sakib Hakim", "Brother"],
];
export const ROSTER = people.map(([name, father, occupation, area, nominee, relation], i) => ({
  mid: `M-${String(i + 1).padStart(3, "0")}`, name, mobile: demoMobile(101 + i),
  // Six members hold a double share: 36 members, 42 shares.
  shares: [2, 6, 12, 15, 20, 25].includes(i) ? 2 : 1,
  address: `House ${7 + (i * 5) % 60}, Road ${1 + (i * 3) % 14}, ${area}, Dhaka`,
  profile: { father_name: father, occupation, permanent_address: `${area}, Dhaka`, nominee_name: nominee, nominee_relation: relation, nominee_mobile: demoMobile(301 + i), nominee_share_percent: 100 },
}));
export const TOTAL_SHARES = ROSTER.reduce((sum, member) => sum + member.shares, 0);
